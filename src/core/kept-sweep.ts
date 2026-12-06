// kept-sweep — where a change's kept records (kept.ts) come from and when they go. An older factory kept them in the
// project's clone, <clone>/.claude/runs/<change>/<head>/. Each orchestrator pass moves any such change folder to the
// factory's home, never over a record the home already holds, and then deletes the clone's copy; the pid files that
// folder also holds stay. Reconcile marks a merged change's records, when it has any, with the merge's time
// (merged.json), and each pass deletes the records of a change merged more than KEPT_DAYS ago. The ticket's run
// records and its timeline line stay.
// **Today:** a change closed without a merge is never marked, so its records stay until a person deletes them.
// Nothing here throws: a step it cannot take is a problem line for the pass's log.

import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Result } from "./forge/api.js";
import { prop } from "./field.js";
import { attempt } from "./review/safe.js";

export const KEPT_DAYS = 30;
export const MERGED_FILE = "merged.json";

const DAY_MS = 24 * 60 * 60_000;
const CHANGE = /^\d+$/;

export type Swept = { readonly count: number; readonly problems: readonly string[] };

export function formerRecordsDirOf(clone: string): string {
  return join(clone, ".claude", "runs");
}

async function changeDirs(dir: string): Promise<readonly string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory() && CHANGE.test(e.name)).map((e) => e.name);
}

function swept(results: readonly Result<boolean>[]): Swept {
  const problems = results.flatMap((r) => (r.kind === "failed" ? [r.reason] : []));
  return { count: results.filter((r) => r.kind === "ok" && r.value).length, problems };
}

function moveOne(from: string, to: string): Promise<Result<boolean>> {
  return attempt(async () => {
    await mkdir(to, { recursive: true, mode: 0o700 });
    await cp(from, to, { recursive: true, force: false, errorOnExist: false });
    await rm(from, { recursive: true, force: true });
    return true;
  }, `cannot move the kept records ${from} to ${to}`);
}

export async function moveFormerRecords(input: {
  readonly clone: string;
  readonly recordsDir: string;
}): Promise<Swept> {
  const former = formerRecordsDirOf(input.clone);
  const names = await changeDirs(former);
  return swept(await Promise.all(names.map((n) => moveOne(join(former, n), join(input.recordsDir, n)))));
}

export async function markMerged(input: {
  readonly recordsDir: string;
  readonly change: number;
  readonly at: string;
}): Promise<Result<"marked" | "nothing kept">> {
  const dir = join(input.recordsDir, String(input.change));
  const held = await stat(dir).then(
    (s) => s.isDirectory(),
    () => false,
  );
  if (!held) {
    return { kind: "ok", value: "nothing kept" };
  }
  return attempt(async () => {
    await writeFile(join(dir, MERGED_FILE), `${JSON.stringify({ at: input.at })}\n`, { mode: 0o600 });
    return "marked" as const;
  }, `cannot mark the kept records of change ${input.change} merged`);
}

function timeIn(text: string): number {
  try {
    const at = prop(JSON.parse(text), "at");
    return typeof at === "string" ? Date.parse(at) : Number.NaN;
  } catch {
    return Number.NaN;
  }
}

async function mergedAt(dir: string): Promise<Result<number | "unmarked">> {
  const text = await readFile(join(dir, MERGED_FILE), "utf8").catch(() => undefined);
  if (text === undefined) {
    return { kind: "ok", value: "unmarked" };
  }
  const at = timeIn(text);
  return Number.isNaN(at)
    ? { kind: "failed", reason: `the kept records ${dir} stay: ${MERGED_FILE} names no merge time` }
    : { kind: "ok", value: at };
}

async function pruneOne(dir: string, now: number): Promise<Result<boolean>> {
  const merged = await mergedAt(dir);
  if (merged.kind === "failed" || merged.value === "unmarked" || now - merged.value <= KEPT_DAYS * DAY_MS) {
    return merged.kind === "failed" ? merged : { kind: "ok", value: false };
  }
  return attempt(async () => {
    await rm(dir, { recursive: true, force: true });
    return true;
  }, `cannot delete the kept records ${dir}`);
}

export async function pruneKept(input: { readonly recordsDir: string; readonly now: number }): Promise<Swept> {
  const names = await changeDirs(input.recordsDir);
  return swept(await Promise.all(names.map((n) => pruneOne(join(input.recordsDir, n), input.now))));
}
