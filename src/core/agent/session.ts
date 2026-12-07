// session — the session store (ADR-0035): a run that continues the same work resumes its own kept session, and a new
// judgment starts fresh. The same work is one role on one ticket. Its kept session is the last such run's transcript,
// <home>/runs/<project>/<ticket>/sessions/<role>.jsonl, beside the ticket's run record and its traces, with
// <role>.json naming the CLI, the session's id, how many runs it holds and when it was kept; each file 0600 in a 0700
// folder. The run asks for "fresh" or "resume"; which work resumes is the orchestrator's choice, not this file's.
//   plan      a CLI whose adapter says can.resume starts with a known id: a new one, or the kept one when the run asks
//             to resume and the store holds one this CLI wrote. A CLI without can.resume runs fresh from the records,
//             with no id, and nothing is kept
//   put back  before the runner starts, the kept transcript goes into the clone where the CLI looks for it; one that
//             cannot be put back makes the run fresh, with the reason
//   keep      after the runner stops, however it ended (an OOM kill, a stall or the time limit too), the transcript the
//             CLI wrote into the clone is kept, each line scrubbed as a trace's is (P4). A line that is not JSON, such as
//             the half line a killed run left, is dropped. A run whose CLI wrote no transcript, such as one whose
//             runner never started, changes nothing kept. An empty transcript, or one over SESSION_MAX_BYTES, is not
//             kept, and the work's older session goes too, so the next run starts fresh rather than from a session the
//             last run moved past. A failed keep never fails the run
//   prune     a session not kept again for SESSION_DAYS is deleted at the start of each orchestrator pass
// After a run whose CLI wrote a transcript, one {"type":"session"} line in the run's trace says which session it used and
// whether it was kept.
// Nothing here throws.

import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { recordPath, type Where } from "../dispatch/records.js";
import { prop } from "../field.js";
import type { Result } from "../forge/api.js";
import { attempt } from "../review/safe.js";
import { scrubbedJson } from "../scrub.js";
import { plainName } from "../spec.js";
import { NO_SESSION, type Can, type SessionArg, type SessionCli } from "./claude-writer.js";

export const SESSION_MAX_BYTES = 50 * 1024 * 1024;
export const SESSION_DAYS = 30;
const DAY_MS = 24 * 60 * 60_000;

export type SessionWork = Where & { readonly role: string };
export type SessionWant = "fresh" | "resume";
export type SessionAgent = { readonly name: string; readonly can: Can };
export type KeptSession = { readonly cli: string; readonly id: string; readonly runs: number; readonly at: string };

export type SessionPlan =
  | { readonly kind: "none" }
  | { readonly kind: "fresh"; readonly id: string; readonly cli: SessionCli; readonly why: string }
  | { readonly kind: "resume"; readonly id: string; readonly cli: SessionCli; readonly runs: number };

export type SessionStart = {
  readonly work: SessionWork;
  readonly agent: SessionAgent;
  readonly repo: string;
  readonly want: SessionWant;
  readonly newId?: () => string;
};

type Paths = { readonly dir: string; readonly transcript: string; readonly meta: string };
type Started = Exclude<SessionPlan, { readonly kind: "none" }>;
type Resumed = Extract<SessionPlan, { readonly kind: "resume" }>;

function pathsOf(work: SessionWork): Result<Paths> {
  const record = recordPath(work);
  if (record.kind === "failed" || !plainName(work.role)) {
    return { kind: "failed", reason: `no session store for ${JSON.stringify(work.role)} on this ticket` };
  }
  const dir = join(record.value.slice(0, -".jsonl".length), "sessions");
  return {
    kind: "ok",
    value: { dir, transcript: join(dir, `${work.role}.jsonl`), meta: join(dir, `${work.role}.json`) },
  };
}

const TEXTS = ["cli", "id", "at"] as const;

function count(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isKept(value: unknown): value is KeptSession {
  return TEXTS.every((n) => typeof prop(value, n) === "string") && count(prop(value, "runs"));
}

function keptOf(value: unknown): KeptSession | undefined {
  return isKept(value) ? { cli: value.cli, id: value.id, runs: value.runs, at: value.at } : undefined;
}

export async function readKeptSession(work: SessionWork): Promise<KeptSession | undefined> {
  const paths = pathsOf(work);
  if (paths.kind === "failed") {
    return undefined;
  }
  const text = await readFile(paths.value.meta, "utf8").catch(() => "");
  try {
    return keptOf(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function fresh(cli: SessionCli, start: SessionStart, why: string): SessionPlan {
  return { kind: "fresh", id: (start.newId ?? randomUUID)(), cli, why };
}

export async function planSession(start: SessionStart): Promise<SessionPlan> {
  const cli = start.agent.can.resume;
  if (cli === undefined) {
    return { kind: "none" };
  }
  if (start.want === "fresh") {
    return fresh(cli, start, "the run asked for a fresh session");
  }
  const kept = await readKeptSession(start.work);
  return kept === undefined || kept.cli !== start.agent.name
    ? fresh(cli, start, "nothing is kept for this work")
    : { kind: "resume", id: kept.id, cli, runs: kept.runs };
}

async function copiedBack(start: SessionStart, plan: Resumed, own: string): Promise<SessionPlan> {
  const paths = pathsOf(start.work);
  const to = join(own, plan.cli.files(plan.id).put);
  const put = await attempt(async () => {
    const text = await readFile(paths.kind === "ok" ? paths.value.transcript : "", "utf8");
    await mkdir(dirname(to), { recursive: true, mode: 0o700 });
    await writeFile(to, text, { mode: 0o600 });
  }, "the kept session could not be put back");
  return put.kind === "ok" ? plan : fresh(plan.cli, start, put.reason);
}

async function putBack(start: SessionStart, plan: SessionPlan): Promise<SessionPlan> {
  if (plan.kind === "none") {
    return plan;
  }
  const own = join(start.repo, plan.cli.dir);
  const made = await attempt(() => mkdir(own, { recursive: true, mode: 0o700 }), `cannot make ${plan.cli.dir}`);
  if (made.kind === "failed") {
    return { kind: "none" };
  }
  return plan.kind === "fresh" ? plan : copiedBack(start, plan, own);
}

export async function startSession(start: SessionStart): Promise<SessionPlan> {
  return putBack(start, await planSession(start));
}

export function sessionArg(plan: SessionPlan): SessionArg {
  return plan.kind === "none" ? NO_SESSION : { kind: plan.kind, id: plan.id };
}

type Written = { readonly path: string; readonly bytes: number };

async function writtenIn(root: string, folder: string, name: string): Promise<readonly Written[]> {
  const path = join(root, folder, name);
  const found = await stat(path).catch(() => undefined);
  return found?.isFile() === true ? [{ path, bytes: found.size }] : [];
}

async function written(repo: string, plan: Started): Promise<Written | undefined> {
  const files = plan.cli.files(plan.id);
  const root = join(repo, plan.cli.dir, files.root);
  const folders = await readdir(root).catch(() => [] as string[]);
  const each = (await Promise.all(folders.map((f) => writtenIn(root, f, files.name)))).flat();
  return each.toSorted((a, b) => b.bytes - a.bytes)[0];
}

function scrubbedLine(line: string): readonly string[] {
  try {
    return [scrubbedJson(JSON.parse(line) as unknown)];
  } catch {
    return [];
  }
}

export function scrubbedSession(text: string): string {
  const lines = text.split("\n").flatMap(scrubbedLine);
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

async function readWritten(found: Written, max: number): Promise<Result<string>> {
  if (found.bytes > max) {
    return { kind: "failed", reason: `the session is over ${max} bytes` };
  }
  const text = scrubbedSession(await readFile(found.path, "utf8").catch(() => ""));
  return text === ""
    ? { kind: "failed", reason: "the session the CLI wrote holds no line" }
    : { kind: "ok", value: text };
}

async function stored(paths: Paths, text: string, kept: KeptSession): Promise<Result<KeptSession>> {
  return attempt(async () => {
    await mkdir(paths.dir, { recursive: true, mode: 0o700 });
    await writeFile(`${paths.transcript}.new`, text, { mode: 0o600 });
    await rename(`${paths.transcript}.new`, paths.transcript);
    await writeFile(paths.meta, `${JSON.stringify(kept)}\n`, { mode: 0o600 });
    return kept;
  }, `cannot keep the session in ${paths.dir}`);
}

async function forget(paths: Paths): Promise<void> {
  await Promise.all([paths.transcript, paths.meta].map((p) => rm(p, { force: true }).catch(() => undefined)));
}

export type SessionEnd = {
  readonly work: SessionWork;
  readonly agent: SessionAgent;
  readonly repo: string;
  readonly plan: SessionPlan;
  readonly now: number;
  readonly max?: number;
};

export type Kept = { readonly kind: "none" } | Result<KeptSession>;

function metaOf(end: SessionEnd, plan: Started): KeptSession {
  const runs = plan.kind === "resume" ? plan.runs + 1 : 1;
  return { cli: end.agent.name, id: plan.id, runs, at: new Date(end.now).toISOString() };
}

async function keptFrom(end: SessionEnd, plan: Started, paths: Paths): Promise<Kept> {
  const found = await written(end.repo, plan);
  if (found === undefined) {
    return { kind: "none" };
  }
  const text = await readWritten(found, end.max ?? SESSION_MAX_BYTES);
  const kept = text.kind === "ok" ? await stored(paths, text.value, metaOf(end, plan)) : text;
  if (kept.kind === "failed") {
    await forget(paths);
  }
  return kept;
}

export async function keepSession(end: SessionEnd): Promise<Kept> {
  const { plan } = end;
  if (plan.kind === "none") {
    return { kind: "none" };
  }
  const paths = pathsOf(end.work);
  return paths.kind === "ok" ? keptFrom(end, plan, paths.value) : paths;
}

export function sessionLine(plan: SessionPlan, kept: Kept): string {
  if (plan.kind === "none" || kept.kind === "none") {
    return "";
  }
  const asked = plan.kind === "fresh" ? { resumed: false, why: plan.why } : { resumed: true, runs: plan.runs };
  const after = kept.kind === "ok" ? { kept: true } : { kept: false, not: kept.reason };
  return `\n${JSON.stringify({ type: "session", id: plan.id, ...asked, ...after })}\n`;
}

export async function endSession(end: SessionEnd & { readonly note: (line: string) => void }): Promise<Kept> {
  const kept = await keepSession(end);
  const line = sessionLine(end.plan, kept);
  if (line !== "") {
    end.note(line);
  }
  return kept;
}

async function prunedIn(dir: string, now: number): Promise<readonly string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const each = await Promise.all(
    names.map(async (name) => {
      const path = join(dir, name);
      const at = await stat(path).catch(() => undefined);
      const old = at !== undefined && now - at.mtimeMs > SESSION_DAYS * DAY_MS;
      return old
        ? rm(path, { force: true }).then(
            () => "",
            () => `cannot delete the session ${path}`,
          )
        : "";
    }),
  );
  return each.filter((p) => p !== "");
}

export async function pruneSessions(input: {
  readonly home: string;
  readonly project: string;
  readonly now: number;
}): Promise<{ readonly problems: readonly string[] }> {
  if (!plainName(input.project)) {
    return { problems: [`${JSON.stringify(input.project)} is not a plain name`] };
  }
  const root = join(input.home, "runs", input.project);
  const tickets = await readdir(root, { withFileTypes: true }).catch(() => []);
  const each = await Promise.all(
    tickets.filter((t) => t.isDirectory()).map((t) => prunedIn(join(root, t.name, "sessions"), input.now)),
  );
  return { problems: each.flat() };
}
