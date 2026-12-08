// cache — the project's dependency cache on its host (ADR-0034): what the project file asks to warm, the folders each
// fill lives in, its key, and the steps on the host before and after the setup step's box (fill.ts). Nothing here
// starts a box or throws.
//
//   <home>/projects/<p>.json        "cache": {"warm": [argv, …], "images": [ref, …], "keyFiles": [path, …]}
//   <home>/projects/<p>/cache/
//     fill-<UTC stamp>-<6 chars>/    one fill: gradle/ m2/ npm/ images/<n>.tar and cache.json (its key, time, images)
//     current -> fill-…             the newest complete fill
//
// A new fill starts as a copy of current's gradle/, m2/ and npm/, so a refill downloads only what changed; images/ is
// made again from the list. After the box, the host removes Gradle's *.lock and gc.properties files from
// gradle/caches, as Gradle asks of a read-only cache, writes cache.json, and swaps current in one rename of a fresh
// symlink. It keeps the fill current named before, since a box started before the swap may still mount it, and removes
// older ones. A fill that failed removes only its own folder, so current stays.
//
// The key is a sha256 of the cache section, the box image and the git blob of each key file at the default branch's
// head. The setup step runs again only when it changes. A fill that failed writes its key to failed-key, so a pass does
// not run the same failing fill again each poll; a new key, or a fill by hand, tries again, and a finished fill removes
// the file.
// https://docs.gradle.org/current/userguide/dependency_caching.html#sec:shared-readonly-cache

import { createHash, randomBytes } from "node:crypto";
import { cp, mkdir, readdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Result } from "../forge/api.js";
import { codeOf, prop } from "../field.js";
import { argvOf, readProjectRaw, type Argv } from "../project.js";
import { attempt } from "../review/safe.js";
import { IMAGES } from "./cache-plan.js";

export const CACHE_DIR = "cache";
export const CURRENT = "current";
export const FILL_PREFIX = "fill-";
export const STAMP_FILE = "cache.json";
export const FAILED_FILE = "failed-key";
const SEEDED: readonly string[] = ["gradle", "m2", "npm"];

export type CacheConfig = {
  readonly warm: readonly Argv[];
  readonly images: readonly string[];
  readonly keyFiles: readonly string[];
};

export type Stamp = { readonly key: string; readonly filledAt: string; readonly images: readonly string[] };

export type ConfigRead = Result<CacheConfig> | { readonly kind: "none" };

const IMAGE_REF = /^[a-z0-9][a-z0-9._/:@-]*$/;

export function insideRepo(path: string): boolean {
  return path !== "" && !path.startsWith("/") && !path.startsWith("-") && !path.split("/").includes("..");
}

function wordsAt(section: unknown, name: string, ok: (w: string) => boolean): readonly string[] | "bad" {
  const value = prop(section, name) ?? [];
  return Array.isArray(value) && value.every((w): w is string => typeof w === "string" && ok(w)) ? value : "bad";
}

function warmOf(section: unknown): readonly Argv[] | "bad" {
  const value = prop(section, "warm") ?? [];
  const argvs = Array.isArray(value) ? value.map(argvOf) : ["bad" as const];
  return argvs.every((a): a is Argv => a !== "bad") ? argvs : "bad";
}

const WHY =
  '"cache" must hold "warm", a list of commands as lists of words; "images", image names such as ' +
  '"postgres:16-alpine"; and "keyFiles", paths inside the repository';

export function cacheConfigOf(raw: object): ConfigRead {
  const section = prop(raw, "cache");
  if (section === undefined) {
    return { kind: "none" };
  }
  const warm = warmOf(section);
  const images = wordsAt(section, "images", (w) => IMAGE_REF.test(w));
  const keyFiles = wordsAt(section, "keyFiles", insideRepo);
  return warm === "bad" || images === "bad" || keyFiles === "bad"
    ? { kind: "failed", reason: WHY }
    : { kind: "ok", value: { warm, images, keyFiles } };
}

export async function readCacheConfig(input: {
  readonly home: string;
  readonly project: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<ConfigRead> {
  const raw = await readProjectRaw(input, "no cache");
  if (raw.kind !== "ok") {
    return raw.kind === "missing" ? { kind: "none" } : raw;
  }
  const read = cacheConfigOf(raw.value);
  return read.kind === "failed" ? { kind: "failed", reason: `${raw.path}: ${read.reason}` } : read;
}

export function cacheRoot(home: string, project: string): string {
  return join(home, "projects", project, CACHE_DIR);
}

export function cacheKey(input: {
  readonly config: CacheConfig;
  readonly image: string;
  readonly blobs: readonly string[];
}): string {
  const text = JSON.stringify([input.config, input.image, input.blobs]);
  return createHash("sha256").update(text).digest("hex");
}

export async function currentFill(root: string): Promise<string | undefined> {
  return realpath(join(root, CURRENT)).catch(() => undefined);
}

function stampOf(text: string): Stamp | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    const key = prop(value, "key");
    const filledAt = prop(value, "filledAt");
    const images = prop(value, "images");
    return typeof key === "string" && typeof filledAt === "string" && Array.isArray(images)
      ? { key, filledAt, images: images.filter((i): i is string => typeof i === "string") }
      : undefined;
  } catch {
    return undefined;
  }
}

export async function readStamp(root: string): Promise<Stamp | undefined> {
  const text = await readFile(join(root, CURRENT, STAMP_FILE), "utf8").catch(() => "");
  return stampOf(text);
}

function stampName(now: number): string {
  const at = new Date(now)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  return `${FILL_PREFIX}${at}-${randomBytes(3).toString("hex")}`;
}

function unlessMissing(error: unknown): void {
  if (codeOf(error) !== "ENOENT") {
    throw error;
  }
}

async function seed(from: string | undefined, into: string): Promise<void> {
  if (from === undefined) {
    return;
  }
  for (const part of SEEDED) {
    await cp(join(from, part), join(into, part), { recursive: true, verbatimSymlinks: true }).catch(unlessMissing);
  }
}

export async function newFill(root: string, now: number): Promise<Result<string>> {
  const dir = join(root, stampName(now));
  const made = await attempt(async () => {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await mkdir(dir, { mode: 0o700 });
    await seed(await currentFill(root), dir);
    await mkdir(join(dir, IMAGES), { recursive: true });
    return dir;
  }, `cannot make a cache fill in ${root}`);
  if (made.kind === "failed") {
    await dropFill(dir);
  }
  return made;
}

export async function dropFill(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

const LOCKS = (name: string): boolean => name.endsWith(".lock") || name === "gc.properties";

async function cleanLocks(dir: string): Promise<void> {
  const caches = join(dir, "gradle", "caches");
  const entries = await readdir(caches, { recursive: true, withFileTypes: true }).catch(() => []);
  for (const e of entries.filter((d) => d.isFile() && LOCKS(d.name))) {
    await rm(join(e.parentPath, e.name), { force: true });
  }
}

export async function failedKey(root: string): Promise<string> {
  return (await readFile(join(root, FAILED_FILE), "utf8").catch(() => "")).trim();
}

export async function markFailed(root: string, key: string): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 }).catch(() => undefined);
  await writeFile(join(root, FAILED_FILE), `${key}\n`, { mode: 0o600 }).catch(() => undefined);
}

async function swap(root: string, dir: string): Promise<string | undefined> {
  const before = await readlink(join(root, CURRENT)).catch(() => undefined);
  const temp = join(root, `.${CURRENT}-${randomBytes(3).toString("hex")}`);
  await symlink(dir.slice(root.length + 1), temp);
  await rename(temp, join(root, CURRENT));
  return before;
}

async function prune(root: string, keep: readonly string[]): Promise<void> {
  const names = await readdir(root).catch(() => [] as string[]);
  for (const name of names.filter((n) => n.startsWith(FILL_PREFIX) && !keep.includes(n))) {
    await dropFill(join(root, name));
  }
}

export async function finishFill(input: {
  readonly root: string;
  readonly dir: string;
  readonly stamp: Stamp;
}): Promise<Result<string>> {
  const { root, dir } = input;
  return attempt(async () => {
    await cleanLocks(dir);
    await writeFile(join(dir, STAMP_FILE), `${JSON.stringify(input.stamp, null, 2)}\n`, { mode: 0o600 });
    const before = await swap(root, dir);
    await prune(root, [dir.slice(root.length + 1), ...(before === undefined ? [] : [before])]);
    await rm(join(root, FAILED_FILE), { force: true });
    return dir;
  }, `cannot finish the cache fill in ${dir}`);
}
