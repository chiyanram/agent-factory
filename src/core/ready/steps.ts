// steps — the ready check and the local verifier as the dispatcher's steps (#91; #138). Both run branch code, so both
// run only in a fresh box (boxrun.ts), and both read their commands from the project file, never from the branch.
//
//   ready    first the floor guard (floor.ts) reads the diff on the host: a test check hit (a deleted test or test
//            case, a skip, a removed assertion, a changed judge file) fails the check at once for a person
//            (needs-human), with its file:line, unless the ticket's waiver (waiver.ts) clears it; a suppression with no
//            reason or an empty catch fails it for the writer; no box runs on a hit. A guard that cannot read the diff
//            or the waiver fails the step, so a person looks. The lane check (lane.ts, #230) reads the lane the same
//            diff needs, and the result carries it for the dispatcher to compare with the lane a human said yes to. An
//            acceptance criterion with no evidence row (AC-n) fails the check. Then each evidence row of the
//            writer's report runs again at the head. A row whose command needs a shell, or starts with a program that
//            is neither one of the read-only set (command.ts, #444) nor on the project file's list, fails the check:
//            the writer is sent back to fix it. So does a row that cannot prove its criterion (proof.ts, #444): one
//            gate command given for several criteria, before any box starts, or a result that quotes nothing its
//            command printed, after the rows ran. Under a forge-ci gate, a row that runs the build or the tests is
//            not run again: it reads "proven by CI" (ci-rows.ts), and only the read-only rows go to the box, none if
//            there are none. A failed check keeps
//            why it failed with the head (kept.ts), and a failed row's output with it, before its result is recorded:
//            the writer's rework run reads it (#199). Once the rows ran, the host posts each row's re-run beside the
//            result the writer claimed (rerun-note.ts, #430).
//            At a QA head, two checks come first (qa-head.ts): every AC has a test the QA run added that names it, and
//            every row fails at the base with those tests laid over it. Either one that fails stops the check for a
//            person, before any row runs at the head.
//   verify   the project file's one verify command runs at the head (gate "local" only), and the host posts its result
//            as the commit status agent-factory/verify, for people and branch protection. The dispatcher decides from
//            its own record of the run, never from the forge, where any other check could read as green. It posts
//            "pending" first, so a run that dies leaves no green status. A failed run keeps the end of its output with
//            the head (kept.ts), which a CI run of the writer reads (#171).

import type { Result } from "../forge/api.js";
import { keepText, tailOf } from "../kept.js";
import { dataFence } from "../review/fence.js";
import type { Forge, StatusState } from "../forge/types.js";
import type { ReadyFacts, RunInput, Steps } from "../dispatch/steps.js";
import type { Argv, ProjectFile } from "../project.js";
import type { Evidence } from "../report.js";
import { commandArgv, evidencePrograms, GIT_PROGRAM } from "./command.js";
import { gateReused, unquoted } from "./proof.js";
import { rowLine, runInBox, type BoxSetup, type Row } from "./boxrun.js";
import { boxed, lined, ranRow, type Rerun } from "./ci-rows.js";
import type { Lane } from "../spec.js";
import { floorGuard, forHuman, hitsLine, type FloorInput } from "./floor.js";
import { judgeFiles } from "./judge.js";
import { diffLane } from "./lane.js";
import { rerunPost } from "./rerun-note.js";
import type { RedFrom } from "./red.js";
import { qaHead } from "./qa-head.js";

export const VERIFY_CONTEXT = "agent-factory/verify";

export type BoxPlan =
  | { readonly kind: "ready"; readonly setup: BoxSetup; readonly project: ProjectFile; readonly records: string }
  | { readonly kind: "unavailable"; readonly reason: string };

type ReadyPlan = Extract<BoxPlan, { kind: "ready" }>;

type Open = { readonly ticket: string; readonly number: number; readonly branch: string };

function openOf(input: RunInput): Open | "none" {
  return input.change.kind === "open"
    ? { ticket: input.ticket, number: input.change.line.number, branch: input.change.line.branch }
    : "none";
}

function failing(row: Row | "none"): boolean {
  return row !== "none" && (row.ran.kind === "timedOut" || row.ran.code !== 0);
}

function failedRow(rows: readonly Row[]): Row | "none" {
  return rows.find(failing) ?? "none";
}

type Checked = { readonly passed: boolean; readonly why: string; readonly human: boolean; readonly lane?: Lane };

type ReadyInput = RunInput & { readonly evidence: readonly Evidence[]; readonly red?: RedFrom } & ReadyFacts;

const PASSED: Checked = { passed: true, why: "", human: false };

export type WaiverHead = (ticket: string) => Promise<Result<string>>;

type Judged = Checked & { readonly row: Row | "none" };

function judged(checked: Checked): Judged {
  return { ...checked, row: "none" };
}

function argvs(evidence: readonly Evidence[], programs: readonly string[]): Result<ReturnType<typeof commandArgv>[]> {
  const all = evidence.map((e) => commandArgv(e.command, programs));
  const bad = all.findIndex((a) => a.kind === "failed");
  const row = evidence[bad];
  const it = all[bad];
  return row !== undefined && it?.kind === "failed"
    ? {
        kind: "failed",
        reason: `row ${bad + 1} (${row.criterion}): ${JSON.stringify(row.command)} cannot run: ${it.reason}`,
      }
    : { kind: "ok", value: all };
}

function verdict(evidence: readonly Evidence[], reruns: readonly Rerun[]): Judged {
  const i = reruns.findIndex((r) => failing(ranRow(r)));
  const bad = ranRow(reruns[i]);
  if (bad === "none") {
    return quoted(evidence, reruns);
  }
  return {
    passed: false,
    why: `row ${i + 1} (${evidence[i]?.criterion ?? ""}): ${rowLine(bad)}`,
    human: false,
    row: bad,
  };
}

function quoted(evidence: readonly Evidence[], reruns: readonly Rerun[]): Judged {
  const prose = unquoted(evidence, reruns.map(printedText));
  const row = prose === "none" ? "none" : ranRow(reruns[prose.at]);
  return prose === "none" || row === "none"
    ? { ...PASSED, row: "none" }
    : { passed: false, why: prose.why, human: false, row };
}

function printedText(one: Rerun): string {
  const row = ranRow(one);
  return row !== "none" && row.ran.kind === "exited" ? `${row.ran.stdout}\n${row.ran.stderr}` : "";
}

type Guarding = { readonly plan: ReadyPlan; readonly forge: Forge; readonly waiver: WaiverHead };

async function floorInput(g: Guarding, open: Open, input: RunInput): Promise<Result<FloorInput>> {
  const base = await g.forge.defaultBranch();
  if (base.kind === "failed") {
    return base;
  }
  const waived = await g.waiver(input.ticket);
  return waived.kind === "ok"
    ? {
        kind: "ok",
        value: {
          repo: g.plan.setup.repo,
          env: g.plan.setup.env,
          base: base.value,
          branch: open.branch,
          head: input.head,
          testFiles: g.plan.project.ready.testFiles,
          judgeFiles: judgeFiles(g.plan.project),
          waived: waived.value,
        },
      }
    : waived;
}

async function floor(at: FloorInput): Promise<Result<Checked>> {
  const hits = await floorGuard(at);
  if (hits.kind === "failed") {
    return hits;
  }
  return {
    kind: "ok",
    value: hits.value.length === 0 ? PASSED : { passed: false, why: hitsLine(hits.value), human: forHuman(hits.value) },
  };
}

export function criterionId(n: number): string {
  return `AC-${n}`;
}

export function uncovered(criteria: readonly string[], evidence: readonly Evidence[]): readonly string[] {
  return criteria.flatMap((_, i) => {
    const id = new RegExp(`^AC-?${i + 1}(?!\\d)`, "i");
    return evidence.some((e) => id.test(e.criterion.trim())) ? [] : [criterionId(i + 1)];
  });
}

async function covered(
  g: Guarding,
  open: Open,
  input: ReadyInput,
  at: { readonly guarded: Checked; readonly floor: FloorInput },
): Promise<Result<Judged>> {
  const { guarded } = at;
  if (!guarded.passed) {
    return { kind: "ok", value: judged(guarded) };
  }
  const missing = uncovered(input.criteria, input.evidence);
  return missing.length === 0
    ? rerun(g, open, input, at.floor)
    : {
        kind: "ok",
        value: judged({
          passed: false,
          why: `no evidence row for ${missing.join(", ")}: give each acceptance criterion a row whose criterion starts with its id`,
          human: false,
        }),
      };
}

async function guardedLane(at: FloorInput, input: ReadyInput): Promise<Result<Checked & { readonly lane: Lane }>> {
  const guarded = await floor(at);
  if (guarded.kind === "failed") {
    return guarded;
  }
  const lane = await diffLane(at, input.oneWayDoor);
  return lane.kind === "ok" ? { kind: "ok", value: { ...guarded.value, lane: lane.value.lane } } : lane;
}

async function check(g: Guarding, open: Open, input: ReadyInput): Promise<Result<Judged>> {
  if (input.evidence.length === 0) {
    return {
      kind: "ok",
      value: judged({ passed: false, why: "the writer gave no evidence rows to run again", human: false }),
    };
  }
  const at = await floorInput(g, open, input);
  return at.kind === "ok" ? checkAt(g, open, input, at.value) : at;
}

async function checkAt(g: Guarding, open: Open, input: ReadyInput, at: FloorInput): Promise<Result<Judged>> {
  const guarded = await guardedLane(at, input);
  if (guarded.kind === "failed") {
    return guarded;
  }
  const ran = await covered(g, open, input, { guarded: guarded.value, floor: at });
  return ran.kind === "ok" ? { kind: "ok", value: { ...ran.value, lane: guarded.value.lane } } : ran;
}

async function qaFirst(
  g: Guarding,
  open: Open,
  input: ReadyInput,
  at: { readonly floor: FloorInput; readonly commands: readonly Argv[] },
): Promise<Result<Judged | "pass">> {
  if (input.red === undefined) {
    return { kind: "ok", value: "pass" };
  }
  const held = await qaHead({
    setup: g.plan.setup,
    floor: at.floor,
    open,
    from: input.red.from,
    evidence: input.evidence,
    commands: at.commands,
    timeoutSeconds: g.plan.project.ready.timeoutSeconds,
    criteria: input.criteria,
  });
  if (held.kind === "failed") {
    return held;
  }
  const stop = held.value;
  return { kind: "ok", value: stop.kind === "pass" ? "pass" : judged({ passed: false, why: stop.why, human: true }) };
}

async function rerun(g: Guarding, open: Open, input: ReadyInput, at: FloorInput): Promise<Result<Judged>> {
  const { plan } = g;
  const parsed = argvs(input.evidence, plan.project.ready.programs);
  if (parsed.kind === "failed") {
    return { kind: "ok", value: judged({ passed: false, why: parsed.reason, human: false }) };
  }
  const commands = parsed.value.flatMap((a) => (a.kind === "ok" ? [a.value] : []));
  const reused = gateReused(input.evidence, commands, plan.project);
  if (reused !== "") {
    return { kind: "ok", value: judged({ passed: false, why: reused, human: false }) };
  }
  return qaThenHead(g, open, input, { floor: at, commands });
}

async function qaThenHead(
  g: Guarding,
  open: Open,
  input: ReadyInput,
  at: { readonly floor: FloorInput; readonly commands: readonly Argv[] },
): Promise<Result<Judged>> {
  const qa = await qaFirst(g, open, input, at);
  if (qa.kind === "failed") {
    return qa;
  }
  if (qa.value !== "pass") {
    return { kind: "ok", value: qa.value };
  }
  const { plan } = g;
  const { commands } = at;
  const rows = await boxRows(plan, open, input.head, { commands: boxed(commands, plan.project), base: at.floor.base });
  return rows.kind === "ok" ? reported(g, open, input, lined(commands, rows.value, plan.project)) : rows;
}

async function boxRows(
  plan: ReadyPlan,
  open: Open,
  head: string,
  at: { readonly commands: readonly Argv[]; readonly base: string },
): Promise<Result<readonly Row[]>> {
  const { commands, base } = at;
  if (commands.length === 0) {
    return { kind: "ok", value: [] };
  }
  return runInBox({
    setup: plan.setup,
    ...open,
    head,
    commands,
    timeoutSeconds: plan.project.ready.timeoutSeconds,
    ...(commands.some((c) => c[0] === GIT_PROGRAM) ? { history: { base } } : {}),
  });
}

async function reported(g: Guarding, open: Open, input: ReadyInput, reruns: readonly Rerun[]): Promise<Result<Judged>> {
  const judgedRows = verdict(input.evidence, reruns);
  const note = rerunPost(input.head, input.evidence, reruns, judgedRows.passed);
  const noted = await g.forge.note({ number: open.number, post: note });
  return noted.kind === "ok" ? { kind: "ok", value: judgedRows } : noted;
}

export function readyPrograms(plan: BoxPlan): readonly string[] | undefined {
  return plan.kind === "ready" ? evidencePrograms(plan.project.ready.programs) : undefined;
}

const MOST_REASON_CHARS = 2_000;
const MOST_STREAM_CHARS = 8_500;

function cutNote(text: string, most: number): string {
  return text.length <= most ? "" : ` (…${text.length - most} earlier characters cut)`;
}

function lastFenced(title: string, text: string, most: number, info = ""): string {
  return dataFence({ title: `${title}${cutNote(text, most)}`, text: text.slice(-most), info }).trim();
}

function stream(name: string, text: string): readonly string[] {
  return text.trim() === "" ? [] : ["", lastFenced(`${name}, its last lines`, tailOf(text), MOST_STREAM_CHARS, "text")];
}

function printed(row: Row): readonly string[] {
  return row.ran.kind === "exited" ? [...stream("stdout", row.ran.stdout), ...stream("stderr", row.ran.stderr)] : [];
}

export const READY_FILE = "ready.txt";

export function readyOutput(why: string, row: Row | "none"): string {
  return [
    "# The ready check failed",
    "",
    "The host checked your head, and ran your evidence rows again there in a fresh box. It failed:",
    "",
    lastFenced("why", why, MOST_REASON_CHARS),
    ...(row === "none" ? [] : printed(row)),
    "",
  ].join("\n");
}

async function recorded(plan: ReadyPlan, open: Open, head: string, j: Judged): Promise<Result<Checked>> {
  const lane = j.lane === undefined ? {} : { lane: j.lane };
  const result = { kind: "ok", value: { passed: j.passed, why: j.why, human: j.human, ...lane } } as const;
  if (j.passed) {
    return result;
  }
  const at = { recordsDir: plan.records, change: open.number, head };
  const output = await keepText(at, READY_FILE, readyOutput(j.why, j.row));
  return output.kind === "ok" ? result : output;
}

async function readyAt(g: Guarding, open: Open, input: ReadyInput): Promise<Result<Checked>> {
  const checked = await check(g, open, input);
  return checked.kind === "ok" ? recorded(g.plan, open, input.head, checked.value) : checked;
}

export function readyStep(plan: BoxPlan, forge: Forge, waiver: WaiverHead): Steps["ready"] {
  if (plan.kind === "unavailable") {
    return plan;
  }
  return {
    kind: "available",
    run: async (input) => {
      const open = openOf(input);
      return open === "none"
        ? { kind: "failed", reason: "no open change to check" }
        : readyAt({ plan, forge, waiver }, open, input);
    },
  };
}

type Verifying = { readonly forge: Forge; readonly open: Open; readonly head: string };

function post(v: Verifying, state: StatusState, description: string): ReturnType<Forge["status"]> {
  return v.forge.status({ sha: v.head, ref: v.open.branch, state, context: VERIFY_CONTEXT, description });
}

export const VERIFY_FILE = "verify.txt";

export function verifyOutput(row: Row): string {
  return [
    `# The local verifier failed`,
    "",
    `\`${rowLine(row)}\` at your head, in a fresh box.`,
    ...printed(row),
    "",
  ].join("\n");
}

async function kept(plan: ReadyPlan, v: Verifying, bad: Row | "none"): Promise<Result<string>> {
  if (bad === "none") {
    return { kind: "ok", value: "" };
  }
  const at = { recordsDir: plan.records, change: v.open.number, head: v.head };
  return keepText(at, VERIFY_FILE, verifyOutput(bad));
}

async function report(
  plan: ReadyPlan,
  v: Verifying,
  verify: Argv,
  rows: readonly Row[],
): Promise<Result<{ readonly passed: boolean }>> {
  const bad = failedRow(rows);
  const passed = bad === "none" && rows.length === 1;
  const output = await kept(plan, v, bad);
  const posted = output.kind === "ok" ? await post(v, passed ? "success" : "failed", described(verify, bad)) : output;
  return posted.kind === "ok" ? { kind: "ok", value: { passed } } : posted;
}

function described(verify: Argv, bad: Row | "none"): string {
  return bad === "none" ? `${verify.join(" ")} passed` : rowLine(bad);
}

async function verifyRun(plan: ReadyPlan, v: Verifying, verify: Argv): Promise<Result<{ readonly passed: boolean }>> {
  const pending = await post(v, "pending", `${verify.join(" ")} is running in a box`);
  if (pending.kind === "failed") {
    return pending;
  }
  const rows = await runInBox({
    setup: plan.setup,
    ...v.open,
    head: v.head,
    commands: [verify],
    timeoutSeconds: plan.project.ready.timeoutSeconds,
  });
  if (rows.kind === "failed") {
    await post(v, "pending", `the local verifier could not run; a person looks: ${rows.reason}`);
    return rows;
  }
  return report(plan, v, verify, rows.value);
}

async function verifyAt(plan: ReadyPlan, v: Verifying): Promise<Result<{ readonly passed: boolean }>> {
  const gate = plan.project.gate;
  return gate.kind === "local"
    ? verifyRun(plan, v, gate.verify)
    : { kind: "failed", reason: "the project's gate is forge-ci; the local verifier does not run" };
}

export function verifyStep(plan: BoxPlan, forge: Forge): Steps["verify"] {
  if (plan.kind === "unavailable") {
    return plan;
  }
  if (plan.project.gate.kind !== "local") {
    return { kind: "unavailable", reason: "the project's gate is forge-ci" };
  }
  return {
    kind: "available",
    run: async (input) => {
      const open = openOf(input);
      return open === "none"
        ? { kind: "failed", reason: "no open change to verify" }
        : verifyAt(plan, { forge, open, head: input.head });
    },
  };
}
