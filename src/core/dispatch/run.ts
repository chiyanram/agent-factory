// run — runs one action's step for a ticket: the writer, the ready check, the automated review, the local verifier and
// a design review's run, each with its records. A "started" line is written before a run and an "ended" one after it,
// with its reason; a run that fails writes a "spent" line. A run the provider refused at its usage limit writes a
// "parked" line instead (a writer run, a review round, a design run; park.ts), and the project is told once per reset.
// The start is recorded before the claim is taken. A step that is not built yet is refused, and one "setup-refused"
// line is written per cause (refused.ts).

import type { PluginHash } from "../process/use.js";
import { readFile, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { currentSpec } from "../approval.js";
import type { Done, Result } from "../forge/api.js";
import type { Post } from "../post.js";
import { oneWayDoorPathsOf } from "../lane.js";
import { type Lane } from "../spec.js";
import type { Evidence } from "../report.js";
import type { RedFrom } from "../ready/red.js";
import {
  modeOf,
  nextTryOf,
  parkedTaskOf,
  spentAndTrace,
  readRecords,
  record,
  type Event,
  type Phase,
  type Retried,
  type Task,
} from "./records.js";
import { shownAt, UTC } from "../zone.js";
import { dropRepeats, roundsBefore, type EarlierRound, type SpecRead } from "./design.js";
import { keptLine, toVerify, type DesignFinding, type Kept } from "../design/findings.js";
import type { FailedSpent, RoundSpend, Spend } from "./spend.js";
import { refusedLine } from "./refused.js";
import { at, number, say, where } from "./pass-ticket.js";
import { informed } from "./pings.js";
import { asideOf, programsField, ticketAt } from "./state.js";
import type { FailedReason } from "../end-reason.js";
import type { Acted, FoundByRule } from "../review/acted-on.js";
import { overCaps, type Caps } from "./caps.js";
import { periodsAt, readSpends, totalOf } from "./usage.js";
import { namedField, runsField, type Named, type RunNamed } from "../agent/ran.js";
import { type DesignRan, type ReadyFacts, type Steps, type Unavailable } from "./steps.js";
import type { Action, TicketState } from "./table.js";
import { DESIGN_PHASE, PARK_WAIT } from "./park.js";
import type { Limited } from "../agent/usage-limit.js";
import type { Logged, TickSetup } from "./tick.js";

function writerSaid(state: TicketState, value: WriterValue): string {
  if (value.outcome === "done") {
    return "";
  }
  const output = value.output === undefined ? "" : `; output kept in ${value.output}`;
  const nowhere = number(state) === "none" ? "; there is no open change to say so on" : "";
  return `writer ${value.outcome}: ${value.why ?? "no reason recorded"}${output}${nowhere}`;
}

async function claim(setup: TickSetup, state: TicketState): Promise<Done> {
  const line = state.change.kind === "open" ? state.change.line : "none";
  return line === "none" || line.claimed
    ? { kind: "ok" }
    : setup.forge.addLabel({ number: line.number, label: setup.label });
}

async function claimOrClose(setup: TickSetup, state: TicketState): Promise<Done> {
  const claimed = await claim(setup, state);
  if (claimed.kind === "ok") {
    return claimed;
  }
  const kept = await record({
    where: where(setup, state),
    event: { at: at(setup), kind: "setup-refused", phase: "writer", why: `the claim label failed: ${claimed.reason}` },
  });
  if (kept.kind === "failed") {
    setup.log(`${state.ticket}: the refused claim was not recorded: ${kept.reason}`);
  }
  return claimed;
}

function headOf(state: TicketState): string {
  return state.change.kind === "open" ? state.change.line.head : "";
}

async function specHashOf(setup: TickSetup, ticket: string): Promise<string> {
  const spec = await currentSpec(ticketAt(setup, ticket));
  return spec.kind === "spec" ? spec.spec.hash : "";
}

async function answeredFirst(setup: TickSetup, state: TicketState, task: Task): Promise<Done> {
  const answers = "answers" in task ? (task.answers ?? []) : [];
  if (answers.length === 0) {
    return { kind: "ok" };
  }
  const spec = await specHashOf(setup, state.ticket);
  return record({ where: where(setup, state), event: { at: at(setup), kind: "answered", spec, answers } });
}

export async function runWriter(setup: TickSetup, state: TicketState, task: Task): Promise<Logged | Unavailable> {
  const step = setup.steps.writer;
  if (step.kind === "unavailable") {
    return refused(setup, state, "writer", step);
  }
  const kept = await answeredFirst(setup, state, task);
  return kept.kind === "ok" ? startWriter(setup, state, task, step) : kept;
}

async function begin(
  setup: TickSetup,
  state: TicketState,
  step: Extract<Steps["writer"], { kind: "available" }>,
  mode: ReturnType<typeof modeOf>,
): Promise<Result<{ readonly folder: string }>> {
  const folder = await step.folder();
  if (folder.kind === "failed") {
    return folder;
  }
  const named = { folder: folder.value };
  const started = await record({
    where: where(setup, state),
    event: {
      at: at(setup),
      kind: "started",
      phase: "writer",
      mode,
      head: headOf(state),
      plugins: usedBy(setup),
      ...named,
      ...namedField(step.named),
    },
  });
  const claimed = started.kind === "ok" ? await claimOrClose(setup, state) : started;
  if (claimed.kind === "failed") {
    await emptied(named.folder);
    return claimed;
  }
  return { kind: "ok", value: named };
}

async function startWriter(
  setup: TickSetup,
  state: TicketState,
  task: Task,
  step: Extract<Steps["writer"], { kind: "available" }>,
): Promise<Logged> {
  const mode = modeOf(task);
  const begun = await begin(setup, state, step, mode);
  if (begun.kind === "failed") {
    return begun;
  }
  const named = begun.value;
  const ran = await step.run({ ticket: state.ticket, change: state.change, head: headOf(state), task, ...named });
  if (ran.kind !== "ok") {
    return failedSpent(setup, state, headOf(state), ran, "writer");
  }
  const value = ran.value;
  return value.outcome === "parked" ? writerParked(setup, state, task, value) : writerEnded(setup, state, mode, value);
}

function parkedEvent(when: string, task: Task, value: ParkedValue): Extract<Event, { kind: "parked" }> {
  const { until, said } = value.parked ?? { until: "unknown", said: value.why ?? "" };
  const parkedTask = parkedTaskOf(task);
  return {
    at: when,
    kind: "parked",
    phase: "writer",
    head: value.head,
    until,
    said,
    ...(parkedTask === undefined ? {} : { task: parkedTask }),
    ...spentAndTrace(value.spend, value.trace),
    ...runsField(value.runs),
    reason: "usage_limit",
  };
}

function writerParked(setup: TickSetup, state: TicketState, task: Task, value: ParkedValue): Promise<Logged> {
  return parkRecorded(setup, state, parkedEvent(at(setup), task, value));
}

type ParkedLine = Extract<Event, { kind: "parked" }>;

async function parkRecorded(setup: TickSetup, state: TicketState, event: ParkedLine): Promise<Logged> {
  const kept = await record({ where: where(setup, state), event });
  if (kept.kind === "failed") {
    return kept;
  }
  if (event.until !== "unknown") {
    await parkNoticed(setup, state, event.until, event.said);
  }
  return { kind: "ok", said: `${event.phase} parked: ${PARK_WAIT} ${event.until}: ${event.said}` };
}

type ParkedRead = Pick<ParkedLine, "phase" | "head" | "spend" | "trace" | "runs"> & { readonly limit: Limited };

function readOnlyParked(setup: TickSetup, state: TicketState, run: ParkedRead): Promise<Logged> {
  const { limit, ...line } = run;
  return parkRecorded(setup, state, {
    at: at(setup),
    kind: "parked",
    ...line,
    until: limit.until,
    said: limit.said,
    reason: "usage_limit",
  });
}

async function parkNoticed(setup: TickSetup, state: TicketState, until: string, said: string): Promise<void> {
  const path = join(setup.home, "runs", setup.project, "provider-notice.json");
  const before = await readFile(path, "utf8").catch(() => "");
  const key = JSON.stringify({ until });
  if (before === key) {
    return;
  }
  await writeFile(path, key, { mode: 0o600 }).catch(() => undefined);
  const why = `${PARK_WAIT} ${shownAt(until, UTC)}, then its run starts again: ${said}`;
  await informed(setup, { kind: "held", ticket: state.ticket, change: number(state), why });
}

async function emptied(folder: string): Promise<void> {
  await rmdir(folder).catch(() => undefined);
}

type WriterValue = Extract<
  Awaited<ReturnType<Extract<Steps["writer"], { kind: "available" }>["run"]>>,
  { kind: "ok" }
>["value"];

type EndedValue = Exclude<WriterValue, { readonly outcome: "parked" }>;
type ParkedValue = Extract<WriterValue, { readonly outcome: "parked" }>;

async function writerEnded(
  setup: TickSetup,
  state: TicketState,
  mode: ReturnType<typeof modeOf>,
  value: EndedValue,
): Promise<Logged> {
  const ended = await record({
    where: where(setup, state),
    event: { at: at(setup), kind: "writer-ended", mode, ...value },
  });
  const said = writerSaid(state, value);
  return ended.kind === "ok" && said !== "" ? { kind: "ok", said } : ended;
}

function usedBy(setup: TickSetup): readonly PluginHash[] {
  return setup.plugins ?? [];
}

async function startCheck(
  setup: TickSetup,
  state: TicketState,
  phase: "ready" | "review" | "verify",
  head: string,
  named?: Named,
): Promise<Done> {
  return record({
    where: where(setup, state),
    event: { at: at(setup), kind: "started", phase, mode: "none", head, plugins: usedBy(setup), ...namedField(named) },
  });
}

function failedAt(setup: TickSetup, step: Retried, failed: boolean, before: number) {
  return failed ? { nextTry: nextTryOf(step, before + 1, setup.now()) } : {};
}

function evidenceOf(state: TicketState): readonly Evidence[] {
  const w = state.runs.lastWriter;
  return w.kind === "ended" ? w.evidence : [];
}

export function redOf(state: TicketState, head: string): { readonly red?: RedFrom } {
  const qa = state.runs.qa;
  return qa.kind === "done" && qa.head === head && qa.from !== "" ? { red: { from: qa.from } } : {};
}

async function readyFacts(setup: TickSetup, state: TicketState): Promise<Result<ReadyFacts>> {
  const spec = await currentSpec(ticketAt(setup, state.ticket));
  if (spec.kind !== "spec") {
    return { kind: "failed", reason: spec.kind === "missing" ? "the ticket's spec is gone" : spec.reason };
  }
  const oneWayDoor = await oneWayDoorPathsOf(setup);
  return oneWayDoor.kind === "ok"
    ? { kind: "ok", value: { criteria: spec.spec.criteria, oneWayDoor: oneWayDoor.value } }
    : oneWayDoor;
}

async function readyStarted(setup: TickSetup, state: TicketState, head: string): Promise<Result<ReadyFacts>> {
  const facts = await readyFacts(setup, state);
  const started = facts.kind === "ok" ? await startCheck(setup, state, "ready", head) : facts;
  return started.kind === "ok" ? facts : started;
}

export async function runReady(setup: TickSetup, state: TicketState, head: string): Promise<Done | Unavailable> {
  const step = setup.steps.ready;
  if (step.kind === "unavailable") {
    return refused(setup, state, "ready", step);
  }
  const facts = await readyStarted(setup, state, head);
  if (facts.kind === "failed") {
    return facts;
  }
  const ran = await step.run({
    ticket: state.ticket,
    change: state.change,
    head,
    evidence: evidenceOf(state),
    ...redOf(state, head),
    ...facts.value,
  });
  return ran.kind === "ok"
    ? record({ where: where(setup, state), event: readyEnded(setup, state, head, ran.value) })
    : failedSpent(setup, state, head, ran, "ready");
}

function readyEnded(
  setup: TickSetup,
  state: TicketState,
  head: string,
  value: { readonly passed: boolean; readonly why: string; readonly human: boolean; readonly lane?: Lane },
): Event {
  const forWriter = !value.passed && !value.human;
  return {
    at: at(setup),
    kind: "ready-ended",
    head,
    passed: value.passed,
    why: value.why,
    ...(value.human ? { human: true } : {}),
    ...(value.lane === undefined ? {} : { lane: value.lane }),
    ...programsField(setup),
    ...failedAt(setup, "ready", forWriter, state.runs.readyFailures),
    reason: "done",
  };
}

export async function runVerify(setup: TickSetup, state: TicketState, head: string): Promise<Done | Unavailable> {
  const step = setup.steps.verify;
  if (step.kind === "unavailable") {
    return refused(setup, state, "verify", step);
  }
  const started = await startCheck(setup, state, "verify", head);
  if (started.kind !== "ok") {
    return started;
  }
  const ran = await step.run({ ticket: state.ticket, change: state.change, head });
  return ran.kind === "ok"
    ? record({
        where: where(setup, state),
        event: {
          at: at(setup),
          kind: "verify-ended",
          head,
          passed: ran.value.passed,
          ...failedAt(setup, "verify", !ran.value.passed, state.runs.verifyFailures),
          reason: "done",
        },
      })
    : failedSpent(setup, state, head, ran, "verify");
}

function dollarCapped(caps: Caps): boolean {
  return caps.ticket.usd !== "none" || caps.day.usd !== "none";
}

function roomCheck(setup: TickSetup): (() => Promise<Result<number | "unbounded">>) | undefined {
  const step = setup.steps.review;
  const worstUsd = step.kind === "available" ? step.worstUsd : undefined;
  return dollarCapped(setup.caps) ? worstUsd : undefined;
}

async function daySpend(setup: TickSetup): Promise<Spend> {
  const { caps } = setup;
  const runs = caps.day.usd === "none" ? [] : (await readSpends({ home: setup.home, project: setup.project })).runs;
  return totalOf(runs, periodsAt(setup.now(), caps.windowHours).day).spend;
}

async function roundRoom(setup: TickSetup, state: TicketState): Promise<Result<string>> {
  const worstUsd = roomCheck(setup);
  if (worstUsd === undefined) {
    return { kind: "ok", value: "" };
  }
  const worst = await worstUsd();
  return worst.kind === "ok"
    ? {
        kind: "ok",
        value: overCaps({ worst: worst.value, ticket: state.runs.spent, day: await daySpend(setup), caps: setup.caps }),
      }
    : worst;
}

async function heldRound(setup: TickSetup, state: TicketState): Promise<Done | Unavailable | "go"> {
  const room = await roundRoom(setup, state);
  if (room.kind === "failed") {
    return room;
  }
  return room.value === "" ? "go" : { kind: "unavailable", reason: `held: ${room.value}`, held: true };
}

export async function runReview(setup: TickSetup, state: TicketState, head: string): Promise<Logged | Unavailable> {
  const step = setup.steps.review;
  if (step.kind === "unavailable") {
    return refused(setup, state, "review", step);
  }
  const held = await heldRound(setup, state);
  if (held !== "go") {
    return held;
  }
  const started = await startCheck(setup, state, "review", head, step.named);
  if (started.kind !== "ok") {
    return started;
  }
  const ran = await step.run({ ticket: state.ticket, change: state.change, head });
  return ran.kind === "ok"
    ? reviewEnded(setup, state, head, ran.value)
    : failedSpent(setup, state, head, ran, "review");
}

type ReviewValue = {
  readonly actOn: number;
  readonly spend: Spend;
  readonly split?: RoundSpend;
  readonly acted?: Acted;
  readonly lenses?: Readonly<Record<string, number>>;
  readonly citesNotFound?: number;
  readonly found?: FoundByRule;
  readonly skillsMissing?: readonly string[];
  readonly traces?: readonly string[];
  readonly runs?: readonly RunNamed[];
  readonly unposted?: true;
};

function reviewEnded(setup: TickSetup, state: TicketState, head: string, value: ReviewValue): Promise<Done> {
  return record({
    where: where(setup, state),
    event: {
      at: at(setup),
      kind: "review-ended",
      head,
      actOn: value.actOn,
      spend: value.spend,
      ...splitIn(value),
      ...ratings(value),
      ...counts(value),
      ...tracesIn(value),
      ...runsField(value.runs),
      ...(value.unposted === true ? { unposted: true } : {}),
      ...failedAt(setup, "review", value.actOn > 0, state.runs.reviewFailures),
      reason: "done",
    },
  });
}

function ratings(value: { readonly acted?: Acted; readonly lenses?: Readonly<Record<string, number>> }): {
  readonly acted?: Acted;
  readonly lenses?: Readonly<Record<string, number>>;
} {
  return {
    ...(value.acted === undefined ? {} : { acted: value.acted }),
    ...(value.lenses === undefined ? {} : { lenses: value.lenses }),
  };
}

function counts(value: ReviewValue): Pick<ReviewValue, "citesNotFound" | "found" | "skillsMissing"> {
  return {
    ...(value.citesNotFound === undefined ? {} : { citesNotFound: value.citesNotFound }),
    ...(value.found === undefined ? {} : { found: value.found }),
    ...(value.skillsMissing === undefined ? {} : { skillsMissing: value.skillsMissing }),
  };
}

function splitIn(ran: { readonly split?: RoundSpend }): { readonly split?: RoundSpend } {
  return ran.split === undefined ? {} : { split: ran.split };
}

function tracesIn(ran: { readonly traces?: readonly string[] }): { readonly traces?: readonly string[] } {
  return ran.traces === undefined ? {} : { traces: ran.traces };
}

async function failedSpent(
  setup: TickSetup,
  state: TicketState,
  head: string,
  ran: FailedSpent,
  phase: "writer" | "review" | "ready" | "verify",
): Promise<Logged> {
  if (ran.limit !== undefined) {
    return readOnlyParked(setup, state, {
      phase,
      head,
      limit: ran.limit,
      ...measuredOf(ran.spend),
      ...runsField(ran.runs),
    });
  }
  const kept = await record({
    where: where(setup, state),
    event: {
      at: at(setup),
      kind: "spent",
      phase,
      head,
      ...measuredOf(ran.spend),
      ...splitIn(ran),
      ...tracesIn(ran),
      ...runsField(ran.runs),
      reason: ran.end ?? "unknown",
    },
  });
  if (kept.kind === "failed") {
    setup.log(`${state.ticket}: the failed ${phase} run's end was not recorded: ${kept.reason}`);
  }
  return { kind: "failed", reason: ran.reason };
}

function measuredOf(spend: Spend | undefined): { readonly spend?: Spend } {
  return spend !== undefined && (spend.usd > 0 || spend.tokens > 0) ? { spend } : {};
}

async function refused(setup: TickSetup, state: TicketState, phase: Phase, step: Unavailable): Promise<Unavailable> {
  const line = step.held === true ? undefined : refusedLine(state.runs, phase, step.reason, at(setup));
  const kept = line === undefined ? { kind: "ok" as const } : await record({ where: where(setup, state), event: line });
  if (kept.kind === "failed") {
    setup.log(`${state.ticket}: the refused ${phase} setup was not recorded: ${kept.reason}`);
  }
  return step;
}

type DesignAction = Extract<Action, { kind: "design" }>;

async function earlierOf(setup: TickSetup, state: TicketState, a: DesignAction): Promise<readonly EarlierRound[]> {
  const events = await readRecords(where(setup, state), { warn: setup.log, ...asideOf(setup) });
  return events.kind === "ok" ? roundsBefore(events.value, { spec: a.spec }) : [];
}

function earlierField(rounds: readonly EarlierRound[]): { readonly earlier?: readonly EarlierRound[] } {
  return rounds.length === 0 ? {} : { earlier: rounds };
}

type ReviewRan = Result<DesignRan<{ readonly findings: readonly DesignFinding[] }>>;

function lessRepeats(setup: TickSetup, state: TicketState, ran: ReviewRan, rounds: readonly EarlierRound[]): ReviewRan {
  if (ran.kind === "failed" || ran.value.kind === "failed" || rounds.length === 0) {
    return ran;
  }
  const left = dropRepeats(ran.value.findings, rounds);
  if (left.dropped > 0) {
    setup.log(`${state.ticket}: design review: dropped ${left.dropped} finding(s) an earlier round settled`);
  }
  return { kind: "ok", value: { ...ran.value, findings: left.findings } };
}

async function designFindings(
  setup: TickSetup,
  state: TicketState,
  a: DesignAction,
): Promise<Result<readonly DesignFinding[]>> {
  const events = await readRecords(where(setup, state), { warn: setup.log, ...asideOf(setup) });
  if (events.kind === "failed") {
    return events;
  }
  const review = events.value.findLast(
    (e) =>
      e.kind === "design-ended" &&
      e.step === "review" &&
      e.outcome === "done" &&
      e.spec === a.spec &&
      e.design === undefined,
  );
  return review?.kind === "design-ended"
    ? { kind: "ok", value: review.findings }
    : { kind: "failed", reason: "the design-reviewer's findings at this spec are gone" };
}

type DesignEnded = Extract<Event, { kind: "design-ended" }>;
type DesignResult = Result<
  DesignRan<{ readonly findings?: readonly DesignFinding[]; readonly kept?: readonly Kept[] }>
>;

function answerOf(v: {
  readonly findings?: readonly DesignFinding[];
  readonly kept?: readonly Kept[];
}): Pick<DesignEnded, "findings" | "kept"> {
  return { findings: v.findings ?? [], kept: v.kept ?? [] };
}

function readField(read: SpecRead | "none"): Partial<SpecRead> {
  return read === "none" ? {} : { lane: read.lane, planned: read.planned };
}

function failedDesign(v: {
  readonly why: string;
  readonly end?: FailedReason;
}): Pick<Extract<DesignEnded, { outcome: "failed" }>, "outcome" | "why" | "findings" | "kept" | "reason"> {
  return { outcome: "failed", why: v.why, findings: [], kept: [], reason: v.end ?? "unknown" };
}

function finalField(final: true | undefined): { readonly final?: true } {
  return final === true ? { final: true } : {};
}

function designEnded(setup: TickSetup, a: DesignAction, ran: DesignResult, read: SpecRead | "none"): DesignEnded {
  const base = {
    at: at(setup),
    kind: "design-ended",
    step: a.step,
    spec: a.spec,
    ...readField(read),
  } as const;
  if (ran.kind === "failed") {
    return { ...base, outcome: "failed", why: ran.reason, findings: [], kept: [], reason: "unknown" };
  }
  const v = ran.value;
  const extras = {
    card: v.card,
    ...(v.spend === undefined ? {} : { spend: v.spend }),
    ...(v.trace === undefined ? {} : { trace: v.trace }),
    ...runsField(v.runs),
  };
  return v.kind === "failed"
    ? { ...base, ...failedDesign(v), ...extras, ...finalField(v.final) }
    : { ...base, outcome: "done", why: "", ...answerOf(v), ...extras, reason: "done" };
}

async function runDesignStep(setup: TickSetup, state: TicketState, a: DesignAction): Promise<DesignResult> {
  const rounds = await earlierOf(setup, state, a);
  const input = { ticket: state.ticket, spec: a.spec, ...earlierField(rounds) };
  if (a.step === "review") {
    const step = setup.steps.designReview;
    return step.kind === "available"
      ? lessRepeats(setup, state, await step.run(input), rounds)
      : { kind: "failed", reason: step.reason };
  }
  const step = setup.steps.designVerify;
  if (step.kind === "unavailable") {
    return { kind: "failed", reason: step.reason };
  }
  const findings = await designFindings(setup, state, a);
  return findings.kind === "ok" ? step.run({ ...input, findings: toVerify(findings.value) }) : findings;
}

export async function runDesign(setup: TickSetup, state: TicketState, a: DesignAction): Promise<Logged | Unavailable> {
  const step = a.step === "review" ? setup.steps.designReview : setup.steps.designVerify;
  if (step.kind === "unavailable") {
    return refused(setup, state, DESIGN_PHASE[a.step], step);
  }
  const started = await record({
    where: where(setup, state),
    event: {
      at: at(setup),
      kind: "started",
      phase: DESIGN_PHASE[a.step],
      mode: "none",
      head: "",
      ...namedField(step.named),
    },
  });
  return started.kind === "ok" ? designRan(setup, state, a) : started;
}

function designParked(a: DesignAction, ran: DesignResult): ParkedRead | undefined {
  const v = ran.kind === "ok" ? ran.value : undefined;
  return v?.kind === "failed" && v.limit !== undefined
    ? {
        phase: DESIGN_PHASE[a.step],
        head: "",
        limit: v.limit,
        ...spentAndTrace(v.spend, v.trace),
        ...runsField(v.runs),
      }
    : undefined;
}

async function designRan(setup: TickSetup, state: TicketState, a: DesignAction): Promise<Logged> {
  const ran = await runDesignStep(setup, state, a);
  const parked = designParked(a, ran);
  return parked === undefined ? designDone(setup, state, a, ran) : readOnlyParked(setup, state, parked);
}

async function designDone(setup: TickSetup, state: TicketState, a: DesignAction, ran: DesignResult): Promise<Done> {
  const ended = designEnded(setup, a, ran, await readAt(setup, state, a));
  const kept = await record({ where: where(setup, state), event: ended });
  if (kept.kind === "failed") {
    return kept;
  }
  if (ended.outcome === "failed") {
    return { kind: "failed", reason: `the ${DESIGN_PHASE[a.step]} run failed: ${ended.why}` };
  }
  return ended.step === "verify" ? designPosted(setup, state, ended) : { kind: "ok" };
}

async function readAt(setup: TickSetup, state: TicketState, a: DesignAction): Promise<SpecRead | "none"> {
  const current = await currentSpec(ticketAt(setup, state.ticket));
  return current.kind === "spec" && current.spec.hash === a.spec
    ? { lane: current.spec.lane, planned: current.spec.planned }
    : "none";
}

export function designPost(ended: DesignEnded): Post {
  const counted = ended.kept.length === 0 ? "no finding kept" : `${ended.kept.length} finding(s) kept`;
  return {
    seat: "coordinator",
    title: `design review: ${counted}; read them, then approve`,
    fields: [{ label: "the hash", value: ended.spec }],
    items: ended.kept.map(keptLine),
  };
}

function designPosted(setup: TickSetup, state: TicketState, ended: DesignEnded): Promise<Done> {
  for (const k of ended.kept) {
    setup.log(`${state.ticket}: design review: ${keptLine(k)}`);
  }
  return say(setup, state, designPost(ended));
}
