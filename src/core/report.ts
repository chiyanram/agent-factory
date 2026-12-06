// report — how a writer run ends (#109; ADR-0012 S13). The writer writes .factory/report.json in its worktree and exits;
// the file is never committed. The host reads it, checks it against the schema, and turns every run end into one of
// three outcomes:
//
//   status     done | asked | blocked                      required
//   evidence   [{criterion, command, result}], at least one  required when done
//   questions  [{question, choices, recommended}], one to twenty, required when asked: every open question at once, each
//              with 2 to 4 short choices and the index of the recommended one; a plain "…" is refused.
//   deviations [{what, why, file, line}], at most ten, done only: each change of a type, signature or file placement
//              from the approved design, posted by the host as a [writer] DEVIATION: note (ADR-0018, #430)
//   approach   "…", at most 2000 characters, done only: why the run built it this way
//   open       ["…"], at most ten, done only: what it did not fix, and what was unclear. Both are optional, an empty
//              one is none, and both are kept on the run record; the next rework, CI or merge run on the change
//              reads them in its task (writer/last-run.ts).
//   blocker    "…"                                          required when blocked
//
// Anything else is blocked, with the reason: a missing, unreadable or malformed report, an unknown status, a field the
// schema does not name, a non-zero exit, a timeout, a stall, or a box that failed. No outcome is guessed. endReasonOf
// names how the run ended for its record line (end-reason.ts): the report's own word after a clean end, how the run
// stopped otherwise, and output_invalid when a clean end left no report the host could read.
//
// The writer controls its worktree, so the read is careful: .factory and the report must be a real folder and a real
// regular file (never a symlink, which could point the host at ~/.ssh), at most 64 KiB. Decide from it only once the
// box has stopped: nothing of the writer's may still run and swap .factory between the checks and the open. A read
// while the writer runs only starts the completion window. The open never follows a symlink, and it does not block,
// so a FIFO cannot hang the host. A reason never quotes the file, not even a key name, since it is posted on the
// change and a report could hold anything.

import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { MOST_QUESTIONS } from "./answers.js";
import { cleanField } from "./post.js";
import type { EndReason } from "./end-reason.js";

export const REPORT_PATH = ".factory/report.json";
export const MAX_REPORT_BYTES = 64 * 1024;
const MAX_TEXT = 2000;
const MAX_EVIDENCE = 50;
const MAX_QUESTIONS = MOST_QUESTIONS;
const MAX_DEFERRED = 20;
const MAX_DEVIATIONS = 10;
const MAX_OPEN = 10;
const MIN_CHOICES = 2;
const MAX_CHOICES = 4;
const MAX_CHOICE = 200;

export type Evidence = { readonly criterion: string; readonly command: string; readonly result: string };

export type Deviation = { readonly what: string; readonly why: string; readonly file: string; readonly line: number };

export const DEVIATION = "DEVIATION:";

export type Question = {
  readonly kind: "choices";
  readonly question: string;
  readonly choices: readonly string[];
  readonly recommended: number;
};

export type Outcome =
  | {
      readonly kind: "done";
      readonly evidence: readonly Evidence[];
      readonly deferred?: readonly string[];
      readonly deviations?: readonly Deviation[];
      readonly approach?: string;
      readonly open?: readonly string[];
    }
  | { readonly kind: "asked"; readonly questions: readonly Question[] }
  | { readonly kind: "blocked"; readonly reason: string; readonly by: "writer" | "host" }
  | { readonly kind: "parked"; readonly until: string; readonly said: string };

export type RunEnd =
  | { readonly kind: "exited"; readonly code: number }
  | { readonly kind: "hungAfterReport"; readonly windowSeconds: number }
  | { readonly kind: "timedOut"; readonly seconds: number }
  | { readonly kind: "stalled"; readonly seconds: number; readonly last: readonly string[] }
  | { readonly kind: "oomKilled" }
  | { readonly kind: "failed"; readonly reason: string };

export type Ending =
  | { readonly kind: "clean" }
  | { readonly kind: "hung"; readonly windowSeconds: number }
  | { readonly kind: "stalled"; readonly last: readonly string[] };

export const CLEAN: Ending = { kind: "clean" };

export function endingOf(end: RunEnd): Ending {
  if (end.kind === "hungAfterReport") {
    return { kind: "hung", windowSeconds: end.windowSeconds };
  }
  return end.kind === "stalled" ? { kind: "stalled", last: end.last } : CLEAN;
}

export function hungLine(ending: Ending): string {
  return ending.kind === "hung"
    ? `the writer hung after its report; the host stopped it after the ${ending.windowSeconds} s completion window`
    : "";
}

export function validReport(file: ReportFile): boolean {
  if (file.kind !== "text") {
    return false;
  }
  const outcome = parseReport(file.text);
  return outcome.kind !== "blocked" || outcome.by === "writer";
}

export type ReportFile =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable"; readonly reason: string };

export const REPORT_INSTRUCTIONS = `When you stop, write ${REPORT_PATH} in the worktree and exit. Never commit it. It is JSON with one "status":
- "done": add "evidence", a list of {"criterion", "command", "result"}, one row per acceptance criterion: the command you ran and what it showed. Start each "criterion" with the criterion's id, AC-1 for the first, AC-2 for the second, and so on: a criterion with no row fails the ready check.
  When the code leaves the approved design (a changed type, signature or file placement), add "deviations", a list of {"what", "why", "file", "line"}, at most ten; never edit the design. A change to what an acceptance criterion observes is no deviation: stop with "asked".
  Add "approach", why you built it this way, in a few lines, and "open", a list of at most ten: what you did not fix, and what was unclear. The next run on this change reads both.
- "asked": add "questions": every question the spec does not answer, all at once in one list, one to twenty. Each is {"question", "choices", "recommended"}: "choices" is a list of 2 to 4 short answers, and "recommended" is the index of the one you recommend, 0 for the first. Never guess an answer.
- "blocked": add "blocker", what stops you. Commit the work you have first.
No other field. A missing or malformed report counts as blocked.`;

type Field = Record<string, unknown>;

function hostBlocked(reason: string): Outcome {
  return { kind: "blocked", reason, by: "host" };
}

export type Check<T> = { readonly kind: "ok"; readonly value: T } | { readonly kind: "bad"; readonly problem: string };

function ok<T>(value: T): Check<T> {
  return { kind: "ok", value };
}

function bad<T>(problem: string): Check<T> {
  return { kind: "bad", problem };
}

function text(value: unknown, what: string): Check<string> {
  if (typeof value !== "string" || cleanField(value) === "") {
    return bad(`${what} must be non-empty text`);
  }
  return value.length > MAX_TEXT ? bad(`${what} is longer than ${MAX_TEXT} characters`) : ok(value.trim());
}

function isRecord(value: unknown): value is Field {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extras(record: Field, named: readonly string[]): number {
  return Object.keys(record).filter((k) => !named.includes(k)).length;
}

function all<T>(checks: readonly Check<T>[]): Check<readonly T[]> {
  const first = checks.find((c) => c.kind === "bad");
  return first?.kind === "bad" ? bad(first.problem) : ok(checks.map((c) => (c as { readonly value: T }).value));
}

const CELLS = ["criterion", "command", "result"] as const;

function evidenceRow(row: unknown, i: number): Check<Evidence> {
  const what = `evidence ${i + 1}`;
  if (!isRecord(row)) {
    return bad(`${what} must be {criterion, command, result}`);
  }
  const extra = extras(row, CELLS);
  const cells = all(CELLS.map((c) => text(row[c], `${what} ${c}`)));
  if (extra > 0 || cells.kind === "bad") {
    return bad(
      extra > 0
        ? `${what} has ${extra} field(s) the schema does not name`
        : (cells as { readonly problem: string }).problem,
    );
  }
  const [criterion, command, result] = cells.value as [string, string, string];
  return ok({ criterion, command, result });
}

function choiceText(value: unknown, what: string): Check<string> {
  const read = text(value, what);
  return read.kind === "ok" && read.value.length > MAX_CHOICE
    ? bad(`${what} is longer than ${MAX_CHOICE} characters`)
    : read;
}

const QUESTION_CELLS = ["question", "choices", "recommended"] as const;

function choicesOf(value: unknown, what: string): Check<readonly string[]> {
  if (!Array.isArray(value) || value.length < MIN_CHOICES || value.length > MAX_CHOICES) {
    return bad(`${what} choices must be a list of ${MIN_CHOICES} to ${MAX_CHOICES}`);
  }
  return all(value.map((c, i) => choiceText(c, `${what} choice ${i + 1}`)));
}

function recommendedOf(pick: unknown, question: string, choices: readonly string[], what: string): Check<Question> {
  const index = Number(pick);
  return Number.isSafeInteger(pick) && index >= 0 && index < choices.length
    ? ok({ kind: "choices", question, choices, recommended: index })
    : bad(`${what} recommended must be the index of one of its choices, 0 for the first`);
}

function choiceQuestion(item: Field, what: string): Check<Question> {
  const question = text(item.question, `${what} question`);
  if (question.kind === "bad") {
    return bad(question.problem);
  }
  const choices = choicesOf(item.choices, what);
  return choices.kind === "bad"
    ? bad(choices.problem)
    : recommendedOf(item.recommended, question.value, choices.value, what);
}

function questionOf(item: unknown, i: number): Check<Question> {
  const what = `question ${i + 1}`;
  if (!isRecord(item)) {
    return bad(`${what} must be {question, choices, recommended}`);
  }
  const extra = extras(item, QUESTION_CELLS);
  return extra > 0 ? bad(`${what} has ${extra} field(s) the schema does not name`) : choiceQuestion(item, what);
}

function listOf<T>(
  value: unknown,
  what: string,
  max: number,
  each: (item: unknown, i: number) => Check<T>,
): Check<readonly T[]> {
  if (!Array.isArray(value) || value.length === 0) {
    return bad(`${what} must be a list with at least one entry`);
  }
  return value.length > max ? bad(`${what} has more than ${max} entries`) : all(value.map(each));
}

export function questionsIn(value: unknown): Check<readonly Question[]> {
  return listOf<Question>(value, "questions", MAX_QUESTIONS, questionOf);
}

function malformed(problem: string): Outcome {
  return hostBlocked(`the report is malformed: ${problem}`);
}

const FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ["done", ["evidence", "deferred", "deviations", "approach", "open"]],
  ["asked", ["questions"]],
  ["blocked", ["blocker"]],
]);

function deferredOf(value: unknown): Check<{ readonly deferred?: readonly string[] }> {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) {
    return ok({});
  }
  const list = listOf(value, "deferred", MAX_DEFERRED, (d, i) => text(d, `deferred ${i + 1}`));
  return list.kind === "ok" ? ok({ deferred: list.value }) : list;
}

const DEVIATION_CELLS = ["what", "why", "file", "line"] as const;

function lineOf(value: unknown, what: string): Check<number> {
  return Number.isSafeInteger(value) && Number(value) >= 0
    ? ok(Number(value))
    : bad(`${what} line must be a whole number`);
}

function deviationRow(row: unknown, i: number): Check<Deviation> {
  const what = `deviation ${i + 1}`;
  if (!isRecord(row)) {
    return bad(`${what} must be {what, why, file, line}`);
  }
  const extra = extras(row, DEVIATION_CELLS);
  return extra > 0 ? bad(`${what} has ${extra} field(s) the schema does not name`) : deviationCells(row, what);
}

function deviationCells(row: Field, what: string): Check<Deviation> {
  const texts = deviationTexts(row, what);
  const line = lineOf(row.line, what);
  if (texts.kind === "bad") {
    return bad(texts.problem);
  }
  return line.kind === "bad" ? bad(line.problem) : ok({ ...texts.value, line: line.value });
}

function deviationTexts(row: Field, what: string): Check<Omit<Deviation, "line">> {
  const said = text(row.what, `${what} what`);
  const why = text(row.why, `${what} why`);
  const file = text(row.file, `${what} file`);
  if (said.kind === "bad") {
    return bad(said.problem);
  }
  if (why.kind === "bad") {
    return bad(why.problem);
  }
  return file.kind === "bad" ? bad(file.problem) : ok({ what: said.value, why: why.value, file: file.value });
}

function deviationsOf(value: unknown): Check<{ readonly deviations?: readonly Deviation[] }> {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) {
    return ok({});
  }
  const list = listOf(value, "deviations", MAX_DEVIATIONS, deviationRow);
  return list.kind === "ok" ? ok({ deviations: list.value }) : list;
}

function approachOf(value: unknown): Check<{ readonly approach?: string }> {
  if (value === undefined || (typeof value === "string" && cleanField(value) === "")) {
    return ok({});
  }
  const approach = text(value, "approach");
  return approach.kind === "ok" ? ok({ approach: approach.value }) : approach;
}

function openOf(value: unknown): Check<{ readonly open?: readonly string[] }> {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) {
    return ok({});
  }
  const list = listOf(value, "open", MAX_OPEN, (o, i) => text(o, `open ${i + 1}`));
  return list.kind === "ok" ? ok({ open: list.value }) : list;
}

type DoneNotes = Omit<Extract<Outcome, { kind: "done" }>, "kind" | "evidence">;

function notesOf(body: Field): Check<DoneNotes> {
  const read = all<DoneNotes>([
    deferredOf(body.deferred),
    deviationsOf(body.deviations),
    approachOf(body.approach),
    openOf(body.open),
  ]);
  return read.kind === "ok" ? ok(Object.assign({}, ...read.value)) : bad(read.problem);
}

function doneOf(body: Field): Outcome {
  const evidence = listOf(body.evidence, "evidence", MAX_EVIDENCE, evidenceRow);
  const notes = notesOf(body);
  if (notes.kind === "bad") {
    return malformed(notes.problem);
  }
  return evidence.kind === "ok"
    ? { kind: "done", evidence: evidence.value, ...notes.value }
    : malformed(evidence.problem);
}

export const REPORT_FIELDS: readonly string[] = [
  "status",
  ...[...FIELDS.values()].flat(),
  ...CELLS,
  ...QUESTION_CELLS,
  ...DEVIATION_CELLS,
];

const READ: Readonly<Record<string, (body: Field) => Outcome>> = {
  done: doneOf,
  asked: (body) => {
    const questions = listOf(body.questions, "questions", MAX_QUESTIONS, questionOf);
    return questions.kind === "ok" ? { kind: "asked", questions: questions.value } : malformed(questions.problem);
  },
  blocked: (body) => {
    const blocker = text(body.blocker, "blocker");
    return blocker.kind === "ok"
      ? { kind: "blocked", reason: blocker.value, by: "writer" }
      : malformed(blocker.problem);
  },
};

function json(text: string): Check<unknown> {
  try {
    return ok(JSON.parse(text.replace(/^\uFEFF/, "")));
  } catch {
    return bad("the report is not JSON");
  }
}

export function parseReport(text: string): Outcome {
  const raw = json(text);
  if (raw.kind === "bad" || !isRecord(raw.value)) {
    return hostBlocked(raw.kind === "bad" ? raw.problem : "the report must be one JSON object");
  }
  const body = raw.value;
  const status = typeof body.status === "string" ? body.status : "";
  const field = FIELDS.get(status);
  if (field === undefined) {
    return hostBlocked("the report's status must be done, asked or blocked");
  }
  const extra = extras(body, ["status", ...field]);
  return extra > 0
    ? hostBlocked(`the report has ${extra} field(s) the schema does not name for ${status}`)
    : READ[status]!(body);
}

function spoken(seconds: number): string {
  return seconds > 0 && seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`;
}

function ended(end: RunEnd): string {
  switch (end.kind) {
    case "exited":
      return `the run exited ${end.code}`;
    case "hungAfterReport":
      return `the writer hung after its report for ${end.windowSeconds} s`;
    case "timedOut":
      return `the run was stopped after ${end.seconds}s`;
    case "stalled":
      return `the run printed nothing for ${spoken(end.seconds)}; the host stopped it`;
    case "oomKilled":
      return "the run went over its box's memory cap, and the kernel killed it";
    case "failed":
      return `the box failed: ${end.reason}`;
  }
}

function cleanEnd(end: RunEnd): boolean {
  return (end.kind === "exited" && end.code === 0) || end.kind === "hungAfterReport";
}

export function decide(input: { readonly end: RunEnd; readonly file: ReportFile }): Outcome {
  if (!cleanEnd(input.end)) {
    return hostBlocked(ended(input.end));
  }
  switch (input.file.kind) {
    case "missing":
      return hostBlocked(`the run wrote no ${REPORT_PATH}`);
    case "unreadable":
      return hostBlocked(`${REPORT_PATH} cannot be read: ${input.file.reason}`);
    case "text":
      return parseReport(input.file.text);
  }
}

const STOPPED: Readonly<Record<Exclude<RunEnd["kind"], "exited" | "hungAfterReport">, EndReason>> = {
  timedOut: "timed_out",
  stalled: "stalled",
  oomKilled: "oom_killed",
  failed: "launch_failed",
};

function cleanReason(outcome: Outcome): EndReason {
  if (outcome.kind === "blocked") {
    return outcome.by === "writer" ? "blocked" : "output_invalid";
  }
  return outcome.kind === "parked" ? "usage_limit" : outcome.kind;
}

export function endReasonOf(end: RunEnd, outcome: Outcome): EndReason {
  if (outcome.kind === "parked") {
    return "usage_limit";
  }
  if (end.kind === "exited" || end.kind === "hungAfterReport") {
    return cleanEnd(end) ? cleanReason(outcome) : "launch_failed";
  }
  return STOPPED[end.kind];
}

type Dir =
  | { readonly kind: "dir"; readonly dev: number; readonly ino: number }
  | { readonly kind: "missing" }
  | { readonly kind: "other" };

async function realDir(path: string): Promise<Dir> {
  try {
    const s = await lstat(path);
    return s.isDirectory() && !s.isSymbolicLink() ? { kind: "dir", dev: s.dev, ino: s.ino } : { kind: "other" };
  } catch (error) {
    return (error as { code?: string }).code === "ENOENT" ? { kind: "missing" } : { kind: "other" };
  }
}

function sameDir(a: Dir, b: Dir): boolean {
  return a.kind === "dir" && b.kind === "dir" && a.dev === b.dev && a.ino === b.ino;
}

async function readCapped(handle: FileHandle): Promise<ReportFile> {
  const s = await handle.stat();
  if (!s.isFile()) {
    return { kind: "unreadable", reason: "it is not a regular file" };
  }
  const buffer = Buffer.alloc(MAX_REPORT_BYTES + 1);
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
  return bytesRead > MAX_REPORT_BYTES
    ? { kind: "unreadable", reason: `it is larger than ${MAX_REPORT_BYTES} bytes` }
    : { kind: "text", text: buffer.subarray(0, bytesRead).toString("utf8") };
}

function openFailure(error: unknown): ReportFile {
  const code = (error as { code?: string }).code;
  return code === "ENOENT"
    ? { kind: "missing" }
    : { kind: "unreadable", reason: code === "ELOOP" ? "it is a symlink" : "it cannot be opened" };
}

async function openReport(worktree: string, before: Dir, path: string = REPORT_PATH): Promise<ReportFile> {
  try {
    const handle = await open(join(worktree, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const after = await realDir(join(worktree, ".factory"));
      return sameDir(before, after)
        ? await readCapped(handle)
        : { kind: "unreadable", reason: ".factory changed while it was read" };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return openFailure(error);
  }
}

export async function loadReport(input: { readonly worktree: string }): Promise<ReportFile> {
  return loadFactoryFile({ worktree: input.worktree, path: REPORT_PATH });
}

export async function loadFactoryFile(input: {
  readonly worktree: string;
  readonly path: string;
}): Promise<ReportFile> {
  const dir = await realDir(join(input.worktree, ".factory"));
  if (dir.kind !== "dir") {
    return dir.kind === "missing"
      ? { kind: "missing" }
      : { kind: "unreadable", reason: ".factory is not a plain folder" };
  }
  return openReport(input.worktree, dir, input.path);
}
