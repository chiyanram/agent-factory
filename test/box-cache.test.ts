import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  cacheConfigOf,
  cacheKey,
  currentFill,
  dropFill,
  finishFill,
  newFill,
  readStamp,
  type CacheConfig,
} from "../src/core/box/cache.js";
import { cacheEnv, cacheMounts, START_SCRIPT, startArgv } from "../src/core/box/cache-plan.js";
import { checkSpec, runArgs, setupArgs } from "../src/core/box/vm-plan.js";
import { DEFAULT_BOX_CAPS } from "../src/core/box/limits.js";
import type { PinnedSpec } from "../src/core/box/vm-plan.js";
import { tempDir } from "./temp.js";

const CONFIG: CacheConfig = {
  warm: [["./gradlew", "--no-daemon", "dependencies"]],
  images: ["postgres:16-alpine"],
  keyFiles: ["gradle/libs.versions.toml"],
};

let root = "";
beforeEach(() => {
  root = join(tempDir("factory-cache-"), "cache");
});
afterEach(() => rmSync(join(root, ".."), { recursive: true, force: true }));

const write = (path: string, text = "x"): void => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};

const stamp = (key: string) => ({ key, filledAt: "2026-12-07T00:00:00.000Z", images: ["postgres:16-alpine"] });

async function filled(key: string, now: number, files: Readonly<Record<string, string>> = {}): Promise<string> {
  const made = await newFill(root, now);
  if (made.kind !== "ok") throw new Error(made.reason);
  for (const [path, text] of Object.entries(files)) {
    write(join(made.value, path), text);
  }
  const done = await finishFill({ root, dir: made.value, stamp: stamp(key) });
  if (done.kind !== "ok") throw new Error(done.reason);
  return done.value;
}

describe("cache: the project file's section", () => {
  it("reads warm commands, images and key files, and none when the section is absent", () => {
    expect(cacheConfigOf({ cache: CONFIG })).toEqual({ kind: "ok", value: CONFIG });
    expect(cacheConfigOf({ cache: {} })).toEqual({ kind: "ok", value: { warm: [], images: [], keyFiles: [] } });
    expect(cacheConfigOf({})).toEqual({ kind: "none" });
  });

  it("refuses an image that docker would read as a flag, and a key file outside the repository", () => {
    expect(cacheConfigOf({ cache: { images: ["--all-tags"] } }).kind).toBe("failed");
    expect(cacheConfigOf({ cache: { keyFiles: ["../secrets"] } }).kind).toBe("failed");
    expect(cacheConfigOf({ cache: { keyFiles: ["/etc/passwd"] } }).kind).toBe("failed");
    expect(cacheConfigOf({ cache: { warm: ["npm ci"] } }).kind).toBe("failed");
  });
});

describe("cache: the key", () => {
  it("changes with the section, the box image and each key file's blob, and only with them", () => {
    const key = cacheKey({ config: CONFIG, image: "sha256:a", blobs: ["gradle/libs.versions.toml=b1"] });
    expect(cacheKey({ config: CONFIG, image: "sha256:a", blobs: ["gradle/libs.versions.toml=b1"] })).toBe(key);
    expect(cacheKey({ config: CONFIG, image: "sha256:b", blobs: ["gradle/libs.versions.toml=b1"] })).not.toBe(key);
    expect(cacheKey({ config: CONFIG, image: "sha256:a", blobs: ["gradle/libs.versions.toml=b2"] })).not.toBe(key);
    expect(cacheKey({ config: { ...CONFIG, images: [] }, image: "sha256:a", blobs: [] })).not.toBe(key);
  });
});

describe("cache: the folders on the host", () => {
  it("makes current point at a finished fill, with its stamp, and none before the first", async () => {
    expect(await currentFill(root)).toBeUndefined();
    const dir = await filled("k1", 0);
    expect(await currentFill(root)).toBe(dir);
    expect(await readStamp(root)).toEqual(stamp("k1"));
  });

  it("removes Gradle's lock files and gc.properties, as Gradle asks of a read-only cache", async () => {
    const dir = await filled("k1", 0, {
      "gradle/caches/modules-2/modules-2.lock": "",
      "gradle/caches/modules-2/gc.properties": "",
      "gradle/caches/modules-2/files-2.1/org.a/a/1/a.jar": "jar",
    });
    expect(existsSync(join(dir, "gradle/caches/modules-2/modules-2.lock"))).toBe(false);
    expect(existsSync(join(dir, "gradle/caches/modules-2/gc.properties"))).toBe(false);
    expect(readFileSync(join(dir, "gradle/caches/modules-2/files-2.1/org.a/a/1/a.jar"), "utf8")).toBe("jar");
  });

  it("starts a new fill from current's tool caches, never its images", async () => {
    await filled("k1", 0, { "gradle/caches/modules-2/files-2.1/a.jar": "a", "npm/x": "n", "images/0.tar": "img" });
    const next = await newFill(root, 1000);
    if (next.kind !== "ok") throw new Error(next.reason);
    expect(readFileSync(join(next.value, "gradle/caches/modules-2/files-2.1/a.jar"), "utf8")).toBe("a");
    expect(readFileSync(join(next.value, "npm/x"), "utf8")).toBe("n");
    expect(readdirSync(join(next.value, "images"))).toEqual([]);
  });

  it("keeps the fill current named before the swap, for a box that still mounts it, and removes older ones", async () => {
    const first = await filled("k1", 0);
    const second = await filled("k2", 1000);
    const third = await filled("k3", 2000);
    expect(readlinkSync(join(root, "current"))).toBe(third.slice(root.length + 1));
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(true);
    expect(readdirSync(root).filter((n) => n.startsWith(".current"))).toEqual([]);
  });

  it("leaves current as it was when a fill is dropped", async () => {
    const good = await filled("k1", 0);
    const next = await newFill(root, 1000);
    if (next.kind !== "ok") throw new Error(next.reason);
    await dropFill(next.value);
    expect(await currentFill(root)).toBe(good);
    expect(existsSync(next.value)).toBe(false);
  });
});

const SPEC: PinnedSpec = {
  image: { kind: "pinned", ref: `factory-box@sha256:${"c".repeat(64)}` },
  worktree: "/runs/box-1/code",
  readOnly: [],
  env: {},
  proxy: "http://factory-egress-ledger:3128",
  network: "factory-int-ledger",
  labels: { project: "ledger", ticket: "42" },
};

const pairs = (args: readonly string[], flag: string): readonly string[] =>
  args.flatMap((a, i) => (args[i - 1] === flag ? [a] : []));

describe("cache: inside a vm box", () => {
  it("mounts the current fill read-only and points each tool's read-only cache at it", () => {
    const args = runArgs({
      name: "b",
      spec: { ...SPEC, cache: { kind: "read", dir: "/c/fill-1" } },
      caps: DEFAULT_BOX_CAPS,
      run: "r",
    });
    expect(pairs(args, "--mount")).toContain("type=bind,src=/c/fill-1,dst=/cache/ro,readonly");
    expect(pairs(args, "--mount")).toContain("type=volume,dst=/cache/rw");
    expect(pairs(args, "--env")).toEqual(
      expect.arrayContaining([
        "GRADLE_USER_HOME=/cache/rw/gradle",
        "GRADLE_RO_DEP_CACHE=/cache/ro/gradle/caches",
        "MAVEN_ARGS=-Dmaven.repo.local=/cache/rw/m2/repository -Dmaven.repo.local.tail=/cache/ro/m2/repository",
        "npm_config_cache=/cache/rw/npm",
        "npm_config_prefer_offline=true",
      ]),
    );
  });

  it("mounts a new fill read-write for the setup step, with no read-only cache", () => {
    const fill = { kind: "fill", dir: "/c/fill-2" } as const;
    expect(cacheMounts(fill)).toEqual(["type=bind,src=/c/fill-2,dst=/cache/fill", "type=volume,dst=/cache/rw"]);
    expect(cacheEnv(fill)).toEqual([
      "GRADLE_USER_HOME=/cache/fill/gradle",
      "MAVEN_USER_HOME=/cache/fill/m2",
      "npm_config_cache=/cache/fill/npm",
      "MAVEN_ARGS=-Dmaven.repo.local=/cache/fill/m2/repository",
    ]);
    expect(cacheEnv(fill).join(" ")).not.toContain("/cache/ro");
  });

  it("runs the copy-and-load script as the box user only in a box that reads a fill", () => {
    const read = setupArgs("b", { uid: 1001, gid: 1002 }, { kind: "read", dir: "/c/fill-1" });
    expect(read.at(-1)).toEqual(["exec", "--user", "box", "b", ...startArgv({ kind: "read", dir: "/c/fill-1" })]);
    expect(setupArgs("b", { uid: 1001, gid: 1002 }, { kind: "fill", dir: "/c/fill-1" })).toHaveLength(4);
    expect(setupArgs("b", { uid: 1001, gid: 1002 })).toHaveLength(4);
    expect(START_SCRIPT).toContain("cp -a /cache/ro/gradle/wrapper /cache/rw/gradle/wrapper");
    expect(START_SCRIPT).toContain('docker load --quiet --input "$f"');
  });

  it("refuses a cache folder that is relative or holds a comma, before docker runs", () => {
    expect(checkSpec({ ...SPEC, cache: { kind: "read", dir: "fill-1" } }).kind).toBe("refused");
    expect(checkSpec({ ...SPEC, cache: { kind: "fill", dir: "/c/a,dst=/etc" } }).kind).toBe("refused");
    expect(checkSpec({ ...SPEC, cache: { kind: "read", dir: "/c/fill-1" } }).kind).toBe("ok");
  });
});
