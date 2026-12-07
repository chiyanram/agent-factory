// The setup step and two runs of one project through the real vm box (vm.ts, vm-plan.ts, cache-plan.ts), the real
// box start (ready/boxrun.ts) and the real fill (ready/fill.ts, box/cache.ts). Only docker is a stand-in: it keeps
// each mount as a real host folder, refuses a write under a read-only one, runs the box's start script with sh on
// those folders, and plays a build tool, `fetch`, that resolves each dependency from the folders its variables name
// and records a download only on a miss, as Gradle, Maven and npm do.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Call, Exit, Runner } from "../src/core/forge/api.js";
import { vmBox } from "../src/core/box/vm.js";
import { cacheRoot, readStamp, type CacheConfig } from "../src/core/box/cache.js";
import { passRefresh, refreshCache, type FillInput } from "../src/core/ready/fill.js";
import { runInBox, type BoxSetup } from "../src/core/ready/boxrun.js";
import { project, type Project } from "./review-repo.js";
import { tempDir } from "./temp.js";

type Mount = { readonly dst: string; readonly src: string; readonly readOnly: boolean };
type Container = { readonly mounts: readonly Mount[]; readonly env: Readonly<Record<string, string | undefined>> };

const OK: Exit = { code: 0, stdout: "", stderr: "" };
const fail = (stderr: string): Exit => ({ code: 1, stdout: "", stderr });

type Runtime = {
  readonly run: Runner;
  readonly downloads: string[];
  readonly loads: () => readonly string[];
  readonly starts: () => number;
};

type State = {
  readonly base: string;
  readonly bin: string;
  readonly downloads: string[];
  readonly live: Map<string, Container>;
  volumes: number;
  starts: number;
};

function flagValues(args: readonly string[], flag: string): readonly string[] {
  return args.flatMap((a, i) => (args[i - 1] === flag ? [a] : []));
}

function scratch(s: State): string {
  s.volumes += 1;
  const dir = join(s.base, `volume-${s.volumes}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function mountOf(spec: string, s: State): Mount {
  const fields = new Map(spec.split(",").map((f) => [f.split("=")[0] ?? "", f.split("=")[1] ?? ""] as const));
  const volume = fields.get("type") === "volume";
  return {
    dst: fields.get("dst") ?? "",
    src: volume ? scratch(s) : (fields.get("src") ?? ""),
    readOnly: spec.split(",").includes("readonly"),
  };
}

function hostOf(c: Container, path: string): { readonly path: string; readonly readOnly: boolean } {
  const m = c.mounts
    .filter((x) => path === x.dst || path.startsWith(`${x.dst}/`))
    .toSorted((a, b) => b.dst.length - a.dst.length)[0];
  if (m === undefined) throw new Error(`no mount holds ${path}`);
  return { path: m.src + path.slice(m.dst.length), readOnly: m.readOnly };
}

function mavenFlag(maven: string, name: string): readonly string[] {
  const flag = maven.split(" ").find((a) => a.startsWith(`-D${name}=`));
  return flag === undefined ? [] : [flag.slice(name.length + 3)];
}

function place(c: Container, where: string | undefined, name: string): string | Exit {
  if (where === undefined) return fail(`no folder for ${name}`);
  const host = hostOf(c, where);
  return host.readOnly ? fail(`${where}: Read-only file system`) : host.path;
}

function foldersFor(c: Container, kind: string): readonly string[] {
  const e = c.env;
  const maven = e.MAVEN_ARGS ?? "";
  const ro = e.GRADLE_RO_DEP_CACHE === undefined ? [] : [`${e.GRADLE_RO_DEP_CACHE}/modules-2`];
  const reads: Readonly<Record<string, readonly string[]>> = {
    gradle: [...ro, `${e.GRADLE_USER_HOME}/caches/modules-2`],
    wrapper: [`${e.GRADLE_USER_HOME}/wrapper/dists`],
    maven: [...mavenFlag(maven, "maven.repo.local.tail"), ...mavenFlag(maven, "maven.repo.local")],
    npm: [`${e.npm_config_cache}`],
  };
  return reads[kind] ?? [];
}

function fetchOne(s: State, c: Container, dep: string): Exit {
  const [kind = "", name = ""] = dep.split(":");
  const folders = foldersFor(c, kind);
  if (folders.some((w) => existsSync(join(hostOf(c, w).path, name)))) return OK;
  const into = place(c, folders.at(-1), dep);
  if (typeof into !== "string") return into;
  s.downloads.push(dep);
  mkdirSync(join(into, name), { recursive: true });
  writeFileSync(join(into, name, ".ok"), "");
  return OK;
}

function dockerSave(c: Container, rest: readonly string[]): Exit {
  const into = place(c, rest[2], "image tar");
  if (typeof into !== "string") return into;
  writeFileSync(into, rest[3] ?? "");
  return OK;
}

function tool(s: State, c: Container, argv: readonly string[]): Exit {
  const [program = "", ...rest] = argv;
  const programs: Readonly<Record<string, () => Exit>> = {
    fetch: () => rest.map((dep) => fetchOne(s, c, dep)).find((x) => x.code !== 0) ?? OK,
    "docker pull": () => (s.downloads.push(`image:${rest[1] ?? ""}`), OK),
    "docker save": () => dockerSave(c, rest),
  };
  const found = programs[program] ?? programs[`${program} ${rest[0] ?? ""}`];
  return found === undefined ? fail(`fake: no program ${program}`) : found();
}

function startScript(s: State, c: Container, script: string): Exit {
  const text = script
    .replaceAll("/cache/ro", hostOf(c, "/cache/ro").path)
    .replaceAll("/cache/rw", hostOf(c, "/cache/rw").path);
  execFileSync("sh", ["-c", text], { env: { PATH: `${s.bin}:${process.env.PATH ?? ""}` } });
  return OK;
}

function commandOf(rest: readonly string[]): readonly string[] {
  return rest.slice(rest[1]?.startsWith("--kill-after") ? 3 : 2);
}

function isStartScript(args: readonly string[], command: readonly string[]): boolean {
  return command[0] === "sh" && args.includes("box") && !args.includes("--workdir");
}

function inContainer(s: State, c: Container, args: readonly string[], rest: readonly string[]): Exit {
  const command = commandOf(rest);
  if (isStartScript(args, command)) return startScript(s, c, command[2] ?? "");
  return command[0] === "sh" ? OK : tool(s, c, command);
}

function exec(s: State, args: readonly string[]): Exit {
  const at = args.findIndex((a) => s.live.has(a));
  const c = s.live.get(args[at] ?? "");
  if (c === undefined) return fail("Error response from daemon: No such container");
  const rest = args.slice(at + 1);
  return rest[0] === "timeout" ? inContainer(s, c, args, rest) : OK;
}

function started(s: State, args: readonly string[]): Exit {
  const name = flagValues(args, "--name")[0] ?? "";
  const mounts = flagValues(args, "--mount").map((m) => mountOf(m, s));
  const env = Object.fromEntries(
    flagValues(args, "--env").map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]),
  );
  s.live.set(name, { mounts, env });
  s.starts += 1;
  return OK;
}

function runtime(base: string): Runtime {
  const s: State = { base, bin: join(base, "bin"), downloads: [], live: new Map(), volumes: 0, starts: 0 };
  mkdirSync(s.bin, { recursive: true });
  writeFileSync(join(s.bin, "docker"), `#!/bin/sh\necho "$1 $4" >> ${join(base, "loads.log")}\n`);
  chmodSync(join(s.bin, "docker"), 0o755);
  const verbs: Readonly<Record<string, (args: readonly string[]) => Exit>> = {
    run: (args) => started(s, args),
    exec: (args) => exec(s, args),
    rm: (args) => (s.live.delete(args.at(-1) ?? ""), OK),
  };
  const run: Runner = async (call: Call) => verbs[call.args[0] ?? ""]?.(call.args) ?? OK;
  const loads = (): readonly string[] => {
    const log = join(base, "loads.log");
    return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  };
  return { run, downloads: s.downloads, loads, starts: () => s.starts };
}

const DEPS = ["wrapper:gradle-9.2", "gradle:org.slf4j/slf4j-api/2.0.17", "maven:junit/junit/4.13.2", "npm:left-pad"];
const CONFIG: CacheConfig = {
  warm: [["fetch", ...DEPS]],
  images: ["postgres:16-alpine"],
  keyFiles: ["deps.txt"],
};

let p: Project;
let base = "";
let rt: Runtime;
let setup: BoxSetup;
let head = "";

beforeEach(() => {
  p = project("feat/x");
  p.write("deps.txt", "slf4j 2.0.17\n");
  head = p.commitAll("deps");
  p.git("push", "-q", "origin", "main");
  base = tempDir("factory-fill-");
  rt = runtime(base);
  let names = 0;
  setup = {
    project: "ledger",
    box: vmBox({
      docker: { run: rt.run, bin: "docker", env: {} },
      image: `factory-box@sha256:${"c".repeat(64)}`,
      owner: { uid: 1001, gid: 1002 },
      newName: () => `factory-box-${++names}`,
      runId: async () => "run-1",
    }),
    image: { kind: "pinned", ref: `factory-box@sha256:${"c".repeat(64)}` },
    egress: async () => ({
      kind: "started",
      proxy: { host: "factory-egress-ledger", port: 3128 },
      network: "factory-int-ledger",
    }),
    repo: p.clone,
    env: p.env,
    runsDir: join(base, "box-runs"),
    cache: cacheRoot(base, "ledger"),
  };
});
afterEach(() => {
  rmSync(p.root, { recursive: true, force: true });
  rmSync(base, { recursive: true, force: true });
});

const fillInput = (config: CacheConfig = CONFIG): FillInput => ({
  home: base,
  setup,
  root: setup.cache ?? "",
  config,
  base: "main",
  timeoutSeconds: 60,
  now: () => Date.parse("2026-12-07T04:00:00Z"),
});

async function aRun(deps: readonly string[] = DEPS) {
  p.git("branch", "-f", "feat/x", "main");
  p.git("push", "-q", "-f", "origin", "feat/x");
  const at = p.git("rev-parse", "main").trim();
  const before = rt.downloads.length;
  const rows = await runInBox({
    setup,
    ticket: "PROJ-12",
    number: 12,
    branch: "feat/x",
    head: at,
    commands: [["fetch", ...deps]],
    timeoutSeconds: 60,
  });
  if (rows.kind !== "ok") throw new Error(rows.reason);
  expect(rows.value.map((r) => (r.ran.kind === "exited" ? r.ran.code : -1))).toEqual([0]);
  return rt.downloads.slice(before);
}

describe("cache fill: a second run downloads no dependency it already has", () => {
  it("downloads every dependency and image once, in the fill, and none in the runs after it", async () => {
    const filled = await refreshCache(fillInput(), true);
    expect(filled.kind === "ok" && filled.value.kind).toBe("filled");
    expect(rt.downloads).toEqual([...DEPS, "image:postgres:16-alpine"]);

    expect(await aRun()).toEqual([]);
    expect(await aRun()).toEqual([]);
    expect(rt.loads()).toEqual([
      expect.stringMatching(/^load \/.*\/images\/0\.tar$/),
      expect.stringMatching(/0\.tar$/),
    ]);
  });

  it("downloads only what a branch adds, into the box's own volume, so the next run downloads it again", async () => {
    await refreshCache(fillInput(), true);
    expect(await aRun([...DEPS, "gradle:com.acme/new/1.0"])).toEqual(["gradle:com.acme/new/1.0"]);
    expect(await aRun([...DEPS, "gradle:com.acme/new/1.0"])).toEqual(["gradle:com.acme/new/1.0"]);
  });

  it("downloads everything in each run when no fill exists, as before the cache", async () => {
    expect(await aRun()).toEqual(DEPS);
    expect(await aRun()).toEqual(DEPS);
  });

  it("never lets a run write into the fill it reads", async () => {
    await refreshCache(fillInput(), true);
    const fill = (await readStamp(setup.cache ?? "")) === undefined ? "" : join(setup.cache ?? "", "current");
    const before = readdirSync(fill, { recursive: true, encoding: "utf8" }).toSorted((a, b) => a.localeCompare(b));
    await aRun([...DEPS, "gradle:com.acme/new/1.0", "npm:new-pad"]);
    expect(readdirSync(fill, { recursive: true, encoding: "utf8" }).toSorted((a, b) => a.localeCompare(b))).toEqual(
      before,
    );
  });
});

describe("cache fill: when it runs again", () => {
  it("fills nothing while the key is the current fill's, and again when a key file changes", async () => {
    await refreshCache(fillInput(), true);
    const count = rt.downloads.length;
    const again = await refreshCache(fillInput(), false);
    expect(again.kind === "ok" && again.value.kind).toBe("fresh");
    expect(rt.downloads).toHaveLength(count);

    p.write("deps.txt", "slf4j 2.0.18\n");
    p.commitAll("bump");
    p.git("push", "-q", "origin", "main");
    const bumped = await refreshCache(
      fillInput({ ...CONFIG, warm: [["fetch", ...DEPS, "gradle:org.slf4j/slf4j-api/2.0.18"]] }),
      false,
    );
    expect(bumped.kind === "ok" && bumped.value.kind).toBe("filled");
    expect(rt.downloads.slice(count)).toEqual(["gradle:org.slf4j/slf4j-api/2.0.18", "image:postgres:16-alpine"]);
  });

  it("keeps the last fill when a fill fails; a pass logs it once and does not run that fill again", async () => {
    await refreshCache(fillInput(), true);
    const before = await readStamp(setup.cache ?? "");
    p.write("deps.txt", "broken\n");
    p.commitAll("break");
    p.git("push", "-q", "origin", "main");
    const lines: string[] = [];
    writeFileSync(join(base, "projects", "ledger.json"), JSON.stringify({ cache: { ...CONFIG, warm: [["nope"]] } }));
    const refresh = passRefresh({
      home: base,
      project: "ledger",
      setup,
      timeoutSeconds: 60,
      defaultBranch: async () => ({ kind: "ok", value: "main" }),
      log: (line) => lines.push(line),
      now: () => 0,
    });
    await refresh?.();
    expect(lines).toEqual([expect.stringMatching(/^cache ledger: not filled, runs use the last fill: .*nope/)]);
    expect(await readStamp(setup.cache ?? "")).toEqual(before);

    const starts = rt.starts();
    await refresh?.();
    expect(lines).toHaveLength(1);
    expect(rt.starts()).toBe(starts);
    const byHand = await refreshCache(fillInput({ ...CONFIG, warm: [["nope"]] }), true);
    expect(byHand.kind).toBe("failed");
    expect(rt.starts()).toBe(starts + 1);
  });

  it("is quiet on a pass when the project file has no cache section", async () => {
    const lines: string[] = [];
    const refresh = passRefresh({
      home: base,
      project: "ledger",
      setup,
      timeoutSeconds: 60,
      defaultBranch: async () => ({ kind: "ok", value: "main" }),
      log: (line) => lines.push(line),
      now: () => 0,
    });
    await refresh?.();
    expect(lines).toEqual([]);
    expect(head).not.toBe("");
  });
});
