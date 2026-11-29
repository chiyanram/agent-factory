// tick — one pass of the orchestrator over a project (#103; ADR-0012 S3). It keeps no memory of its own: every pass
// reads the local START and approval records, the git host (poll), and the run records, decides each ticket with the
// table, then acts:
//   - the shared copy of each approval, once, on the ticket's open PR
//   - forge-only actions (needs-human, release, ping, a design note, a hold, an unread blocker, reconcile) for every
//     ticket that has one
//   - up to runs at once runs (writer, ready check, reviewer, local verifier or a design review's run), one after
//     another (caps.ts)
//   - when a design review's verify pass ends, what it kept goes to the front doors: a note on the ticket's PR
//     when one is open, a ping, and the pass's log
//   - no run at all while the project is at its day cap or its window share (caps.ts), with one notice for it
// A run's step is a seam (steps.ts). A step that is not built yet says so, and the pass records one "setup-refused"
// line per cause for it (refused.ts), which the table reads past, so the ticket is decided the same way next time. A
// "started" record is written before a run and an "ended" one after it, each end with its reason; a run that fails
// writes a "spent" line, which ends nothing. A pass that dies in between leaves the start alone, and the next pass
// hands that ticket to a person. The start
// is recorded before the claim is taken, so a pass that dies between them leaves a run for a person, never a claim
// with no record, which would look like someone else's.
//
// A pass records first and then pings, so each ping goes once; a line that cannot be written sends no ping, and the
// next pass tries again. A ping only informs: one that fails is printed, and the pass goes on. The factory never
// re-runs a red check: a check a person quarantined reads as passed, and any other goes back to the implementer.
//
// A lock file keeps two passes from running at once (a pass by hand while the orchestrator loop runs, a run of an
// hour); src/core/lock.ts takes it, and of two passes that find one stale lock only one keeps it. No
// cron or launchd job runs a pass: a human's command starts the orchestrator loop (orchestrator-loop.ts), and it ends
// by itself when no ticket is in flight. Each pass that polled writes its last-poll time (last-poll.ts), so `status`
// shows a loop that stopped. Each pass first deletes the project's traces older than TRACE_DAYS (trace.ts).
//
// The ticket list is every ticket with a START record, an approval record, or a factory/<ticket> PR. What lets
// the build begin is a human's word: a START and an approval, or in the tiny lane a START alone (table.ts). An
// approval with no START waits. The newer of the two records is when the counts start afresh. The shared copy is a
// note the project's own git host identity posts, `approved by <human> via <door>, the hash <hash>`, for people to
// see. It never starts anything: the orchestrator decides only from the local records.

import type { PluginHash } from "../process/use.js";
import { quarantineItems, type Quarantined } from "../process/quarantine.js";
import { readFile, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { currentSpec, type ApprovalRecord } from "../approval.js";
import type { Done, Result } from "../forge/api.js";
import type { Forge } from "../forge/types.js";
import { pruneTraces } from "./trace.js";
import type { Notify } from "../notify.js";
import { WAITING_LABEL } from "./waiting.js";
import {
  NO_FLIGHT,
  waitingLabels,
  waitingPinged,
  type Flight,
  type WaitingRan,
  type WaitingSetup,
} from "./waiting-pass.js";
import type { Post } from "../post.js";
import { oneWayDoorPathsOf, type LaneProps } from "../lane.js";
import { plainName, type Lane, type SpecStore } from "../spec.js";
import { type StartRecord } from "../start.js";
import { type ReviewAgainRecord } from "../review-again.js";
import type { Evidence } from "../report.js";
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
  type Where,
} from "./records.js";
import type { Kind } from "./event.js";
import type { Via } from "../human-record.js";
import { takeLock, type HeldLock } from "../lock.js";
import { writeLastPoll } from "./last-poll.js";
import { shownAt, UTC } from "../zone.js";
import { timelineOf } from "./timeline.js";
import { dropRepeats, roundsBefore, type EarlierRound, type SpecRead } from "./design.js";
import { whoseTurn } from "./next-step.js";
import { keptLine, toVerify, type DesignFinding, type Kept } from "../design/findings.js";
import type { FailedSpent, RoundSpend, Spend } from "./spend.js";
import { refusedLine } from "./refused.js";
import { at, number, say, where } from "./pass-ticket.js";
import { handOverRun } from "./hand-over.js";
import { informed, turnPinged } from "./pings.js";
import { asideOf, decideAll, issueTicket, programsField, startOf, ticketAt, type Decided, type Read } from "./state.js";
import type { FailedReason } from "../end-reason.js";
import type { Acted, FoundByRule } from "../review/acted-on.js";
import { heldWords, overCaps, projectStop, type Caps, type Stop } from "./caps.js";
import { openAt } from "./hours.js";
import { settingName } from "../settings/machine.js";
import { periodsAt, readSpends, totalOf } from "./usage.js";
import { approvalKey, sharedNote } from "./shared.js";
import { namedField, runsField, type Named, type RunNamed } from "../agent/ran.js";
import { type DesignRan, type ReadyFacts, type Steps, type Unavailable } from "./steps.js";
import { PARK_WAIT, type Action, type Gate, type TicketState } from "./table.js";

export type Logged = { readonly kind: "ok"; readonly said?: string } | Extract<Done, { kind: "failed" }>;

export type TickSetup = {
  readonly home: string;
  readonly project: string;
  readonly forge: Forge;
  readonly label: string;
  readonly steps: Steps;
  readonly gate: Gate;
  readonly readyPrograms?: readonly string[];
  readonly now: () => number;
  readonly quietMinutes: number;
  readonly pollMinutes: number;
  readonly repo: string;
  readonly dryRun: boolean;
  readonly log: (line: string) => void;
  readonly notify: Notify;
  readonly plugins?: readonly PluginHash[];
  readonly lanes?: readonly LaneProps[];
  readonly caps: Caps;
  readonly specs?: SpecStore;
  readonly quarantine?: readonly Quarantined[];
  readonly passLock?: HeldLock;
};

type ActionMap = { readonly [A in Action as A["kind"]]: A };
type ActionKind = keyof ActionMap;
type Handler<R> = { readonly [K in ActionKind]: (setup: TickSetup, state: TicketState, action: ActionMap[K]) => R };

function dispatchOn<K extends ActionKind, R>(
  table: Handler<R>,
  kind: K,
  setup: TickSetup,
  state: TicketState,
  action: ActionMap[K],
): R {
  return table[kind](setup, state, action);
}

async function releaseClaim(setup: TickSetup, state: TicketState, why: string): Promise<Done> {
  const n = number(state);
  const removed =
    n === "none" ? ({ kind: "ok" } as const) : await setup.forge.removeLabel({ number: n, label: setup.label });
  return removed.kind === "ok"
    ? say(setup, state, { seat: "coordinator", title: `released: ${why}`, fields: [], items: [] })
    : removed;
}

function quarantinedAt(state: TicketState): readonly Quarantined[] {
  return state.change.kind === "open" ? (state.change.line.quarantined ?? []) : [];
}

async function ping(setup: TickSetup, state: TicketState, head: string): Promise<Done> {
  const held = quarantinedAt(state);
  const said = await say(setup, state, {
    seat: "coordinator",
    title:
      held.length === 0
        ? `ready for you at ${head.slice(0, 8)}: the gate is green; review and merge`
        : `ready for you at ${head.slice(0, 8)}: the gate is green but for ${held.length} quarantined check(s); review and merge`,
    fields: [],
    items: quarantineItems(held),
  });
  return said.kind === "ok"
    ? record({ where: where(setup, state), event: { at: at(setup), kind: "pinged", head } })
    : said;
}

function writerSaid(state: TicketState, value: WriterValue): string {
  if (value.outcome === "done") {
    return "";
  }
  const output = value.output === undefined ? "" : `; output kept in ${value.output}`;
  const nowhere = number(state) === "none" ? "; there is no open change to say so on" : "";
  return `writer ${value.outcome}: ${value.why ?? "no reason recorded"}${output}${nowhere}`;
}

async function reconcile(setup: TickSetup, state: TicketState): Promise<Done> {
  const n = number(state);
  if (n === "none") {
    return { kind: "ok" };
  }
  await mergedLine(setup, state, n);
  return setup.forge.removeLabel({ number: n, label: setup.label });
}

async function mergedLine(setup: TickSetup, state: TicketState, n: number): Promise<void> {
  const place = where(setup, state);
  const events = await readRecords(place, { warn: () => undefined });
  if (events.kind === "failed") {
    return;
  }
  const merged = await mergeOf(setup, place, events.value, n);
  const kept =
    merged.kind === "ok" && !events.value.some((e) => e.kind === "timeline" && e.number === n)
      ? await record({ where: place, event: timelineOf(events.value, merged.value) })
      : merged;
  if (kept.kind === "failed") {
    setup.log(`${state.ticket}: the merge was not recorded: ${kept.reason}`);
  }
}

async function mergeOf(
  setup: TickSetup,
  place: Where,
  events: readonly Event[],
  n: number,
): Promise<Result<{ readonly number: number; readonly at: string }>> {
  const held = events.find((e) => e.kind === "merged" && e.number === n);
  if (held !== undefined) {
    return { kind: "ok", value: { number: n, at: held.at } };
  }
  const landed = await setup.forge.landed({ number: n });
  if (landed.kind === "failed") {
    return landed;
  }
  const kept = await record({ where: place, event: { kind: "merged", number: n, ...landed.value } });
  return kept.kind === "ok" ? { kind: "ok", value: { number: n, at: landed.value.at } } : kept;
}

const FORGE: Handler<Promise<Done> | "none"> = {
  "needs-human": (setup, state, a) => handOverRun(setup, state, a.why, a.run),
  release: (setup, state, a) => releaseClaim(setup, state, a.why),
  ping: (setup, state, a) => ping(setup, state, a.head),
  "design-note": (setup, state, a) => designNote(setup, state, a),
  held: (setup, state, a) => holdRecorded(setup, state, a),
  "blockers-unread": (setup, state, a) =>
    record({ where: where(setup, state), event: { at: at(setup), kind: "blockers-unread", why: a.why } }),
  reconcile: (setup, state) => reconcile(setup, state),
  wait: () => "none",
  writer: () => "none",
  ready: () => "none",
  review: () => "none",
  verify: () => "none",
  design: () => "none",
};

async function forgeAction(setup: TickSetup, state: TicketState, action: Action): Promise<Done | "none"> {
  return dispatchOn(FORGE, action.kind, setup, state, action);
}

export type Ran = {
  readonly ticket: string;
  readonly action: Action;
  readonly result: Logged | Unavailable;
  readonly held?: boolean;
};

async function claim(setup: TickSetup, state: TicketState): Promise<Done> {
  const line = state.change.kind === "open" ? state.change.line : "none";
  return line === "none" || line.claimed
    ? { kind: "ok" }
    : setup.forge.addLabel({ number: line.number, label: setup.label });
}

function headOf(state: TicketState): string {
  return state.change.kind === "open" ? state.change.line.head : "";
}

async function specHashOf(setup: TickSetup, ticket: string): Promise<string> {
  const spec = await currentSpec(ticketAt(setup, ticket));
  return spec.kind === "spec" ? spec.spec.hash : "";
}

async function answeredFirst(setup: TickSetup, state: TicketState, task: Task): Promise<Done> {
  const answers = task.kind === "fix" || task.kind === "test-first" ? (task.answers ?? []) : [];
  if (answers.length === 0) {
    return { kind: "ok" };
  }
  const spec = await specHashOf(setup, state.ticket);
  return record({ where: where(setup, state), event: { at: at(setup), kind: "answered", spec, answers } });
}

async function runWriter(setup: TickSetup, state: TicketState, task: Task): Promise<Logged | Unavailable> {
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
  const claimed = started.kind === "ok" ? await claim(setup, state) : started;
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

async function writerParked(setup: TickSetup, state: TicketState, task: Task, value: ParkedValue): Promise<Logged> {
  const event = parkedEvent(at(setup), task, value);
  const kept = await record({ where: where(setup, state), event });
  if (kept.kind === "failed") {
    return kept;
  }
  if (event.until !== "unknown") {
    await parkNoticed(setup, state, event.until, event.said);
  }
  return { kind: "ok", said: `writer parked: ${PARK_WAIT} ${event.until}: ${event.said}` };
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

async function runReady(setup: TickSetup, state: TicketState, head: string): Promise<Done | Unavailable> {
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

async function runVerify(setup: TickSetup, state: TicketState, head: string): Promise<Done | Unavailable> {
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

async function runReview(setup: TickSetup, state: TicketState, head: string): Promise<Done | Unavailable> {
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
): Promise<Done> {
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

function designEnded(
  setup: TickSetup,
  a: DesignAction,
  ran: Result<DesignRan<{ readonly findings?: readonly DesignFinding[]; readonly kept?: readonly Kept[] }>>,
  read: SpecRead | "none",
): DesignEnded {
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

async function runDesignStep(
  setup: TickSetup,
  state: TicketState,
  a: DesignAction,
): Promise<Result<DesignRan<{ readonly findings?: readonly DesignFinding[]; readonly kept?: readonly Kept[] }>>> {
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

const DESIGN_PHASE = { review: "design-review", verify: "design-verify" } as const;

async function runDesign(setup: TickSetup, state: TicketState, a: DesignAction): Promise<Done | Unavailable> {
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

async function designRan(setup: TickSetup, state: TicketState, a: DesignAction): Promise<Done> {
  const ended = designEnded(setup, a, await runDesignStep(setup, state, a), await readAt(setup, state, a));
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

function designNote(setup: TickSetup, state: TicketState, a: DesignNoteAction): Promise<Done> {
  setup.log(`${state.ticket}: design review: ${a.why}`);
  return record({
    where: where(setup, state),
    event: { at: at(setup), kind: "design-noted", spec: a.spec, why: a.why },
  });
}

type DesignNoteAction = Extract<Action, { kind: "design-note" }>;

async function holdRecorded(setup: TickSetup, state: TicketState, a: Extract<Action, { kind: "held" }>): Promise<Done> {
  const kept = await record({ where: where(setup, state), event: { at: at(setup), kind: "held", why: a.why } });
  if (kept.kind === "failed" || !a.ping) {
    return kept;
  }
  return informed(setup, { kind: "held", ticket: state.ticket, change: number(state), why: a.why });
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

const RUN: Handler<Promise<Logged | Unavailable> | "none"> = {
  writer: (setup, state, a) => runWriter(setup, state, a.task),
  ready: (setup, state, a) => runReady(setup, state, a.head),
  review: (setup, state, a) => runReview(setup, state, a.head),
  verify: (setup, state, a) => runVerify(setup, state, a.head),
  design: (setup, state, a) => runDesign(setup, state, a),
  "needs-human": () => "none",
  release: () => "none",
  ping: () => "none",
  "design-note": () => "none",
  held: () => "none",
  "blockers-unread": () => "none",
  reconcile: () => "none",
  wait: () => "none",
};

function runAction(setup: TickSetup, state: TicketState, action: Action): Promise<Logged | Unavailable> | "none" {
  return dispatchOn(RUN, action.kind, setup, state, action);
}

type Describe = { readonly [K in ActionKind]: (action: ActionMap[K]) => string };

const DESCRIBE: Describe = {
  wait: (a) => `wait: ${a.why}`,
  "needs-human": (a) => `needs-human: ${a.why}`,
  release: (a) => `release: ${a.why}`,
  writer: (a) => `writer (${modeOf(a.task)}): ${a.why}`,
  ready: (a) => `ready at ${a.head.slice(0, 8)}`,
  review: (a) => `review at ${a.head.slice(0, 8)}`,
  verify: (a) => `local verifier at ${a.head.slice(0, 8)}`,
  design: (a) => `${a.step === "review" ? "design review" : "design verify pass"} at spec ${a.spec.slice(0, 8)}`,
  ping: (a) => `ping at ${a.head.slice(0, 8)}`,
  "design-note": (a) => `design note: ${a.why}`,
  held: (a) => `wait: ${a.why}${a.ping ? " (the person is told)" : ""}`,
  "blockers-unread": (a) => `wait: the git host did not answer for a blocker: ${a.why}`,
  reconcile: () => "reconcile: merged; remove the claim",
};

function describeAs<K extends ActionKind>(kind: K, action: ActionMap[K]): string {
  return DESCRIBE[kind](action);
}

export function describe(action: Action): string {
  return describeAs(action.kind, action);
}

function logResult(setup: TickSetup, ticket: string, result: Logged | Unavailable): void {
  setup.log(`${ticket}: ${result.kind === "ok" ? (result.said ?? "done") : `${result.kind}: ${result.reason}`}`);
}

type Later = { readonly state: TicketState; readonly action: Action };

function unshared(d: Read): { readonly approval: ApprovalRecord; readonly number: number } | "none" {
  const n = d.state.change.kind === "open" ? d.state.change.line.number : "none";
  return d.approved === "none" || d.shared || n === "none" ? "none" : { approval: d.approved, number: n };
}

async function share(setup: TickSetup, d: Read): Promise<void> {
  const due = unshared(d);
  if (due === "none") {
    return;
  }
  const posted = await setup.forge.note({ number: due.number, post: sharedNote(due.approval) });
  const event = { at: at(setup), kind: "shared", approval: approvalKey(due.approval) } as const;
  const kept = posted.kind === "ok" ? await record({ where: where(setup, d.state), event }) : posted;
  if (kept.kind === "failed") {
    setup.log(`${d.state.ticket}: the shared copy of the approval did not go out: ${kept.reason}`);
  }
}

export type Heard = {
  readonly started: StartRecord | "none";
  readonly approved: ApprovalRecord | "none";
  readonly again: ReviewAgainRecord | "none";
};

type Word = { readonly at: string; readonly by: string; readonly via: Via };

function unheard<W extends Word>(events: readonly Event[], kind: Kind, word: W | "none", line: (w: W) => Event) {
  return word === "none" || events.some((e) => e.kind === kind && e.at === word.at) ? [] : [line(word)];
}

export function heardLines(events: readonly Event[], said: Heard): readonly Event[] {
  return [
    ...unheard(events, "begun", said.started, (w) => ({ at: w.at, kind: "begun", by: w.by, via: w.via })),
    ...unheard(events, "approved", said.approved, (w) => ({
      at: w.at,
      kind: "approved",
      by: w.by,
      via: w.via,
      spec: w.spec_hash,
    })),
    ...unheard(events, "review-again", said.again, (w) => ({
      at: w.at,
      kind: "review-again",
      by: w.by,
      via: w.via,
      spec: w.spec_hash,
    })),
  ];
}

async function heard(setup: TickSetup, d: Read): Promise<void> {
  const place = where(setup, d.state);
  const events = await readRecords(place, { warn: () => undefined });
  const started = await startOf(setup, d.state.ticket);
  if (events.kind === "failed" || started.kind === "failed") {
    return;
  }
  for (const event of heardLines(events.value, { started: started.value, approved: d.approved, again: d.again })) {
    const kept = await record({ where: place, event });
    if (kept.kind === "failed") {
      setup.log(`${d.state.ticket}: the ${event.kind} line was not written: ${kept.reason}`);
    }
  }
}

async function forgeThenTurn(setup: TickSetup, d: Read & { readonly action: Action }): Promise<Done | "none"> {
  const done = await forgeAction(setup, d.state, d.action);
  if (done === "none" || done.kind === "ok") {
    await turnPinged(setup, d);
  }
  return done;
}

async function forgePass(setup: TickSetup, decided: readonly Decided[], ran: Ran[]): Promise<readonly Later[]> {
  const later: Later[] = [];
  for (const d of decided) {
    if ("kind" in d) {
      setup.log(`${d.ticket}: broken: ${d.reason}`);
      ran.push({
        ticket: d.ticket,
        action: { kind: "wait", wait: "broken", why: "broken" },
        result: { kind: "failed", reason: d.reason },
      });
      continue;
    }
    setup.log(`${d.state.ticket}: ${describe(d.action)}`);
    await heard(setup, d);
    await share(setup, d);
    const done = await forgeThenTurn(setup, d);
    if (done === "none") {
      later.push(d);
    } else {
      ran.push({ ticket: d.state.ticket, action: d.action, result: done });
      logResult(setup, d.state.ticket, done);
    }
  }
  return later;
}

export const RUN_KINDS: ReadonlySet<ActionKind> = new Set(["writer", "ready", "review", "verify", "design"]);

async function stopNow(setup: TickSetup): Promise<Stop> {
  const { day, window } = setup.caps;
  const set = [day.usd, day.tokens, window.tokens, window.machineTokens].some((l) => l !== "none");
  if (!set) {
    return { kind: "go" };
  }
  const project = await readSpends({ home: setup.home, project: setup.project });
  const machine = window.machineTokens === "none" ? project : await readSpends({ home: setup.home });
  return projectStop({ project: project.runs, machine: machine.runs, now: setup.now(), caps: setup.caps });
}

async function noticed(setup: TickSetup, stop: Extract<Stop, { kind: "stop" }>, first: Later): Promise<void> {
  const path = join(setup.home, "runs", setup.project, "caps-notice.json");
  const before = await readFile(path, "utf8").catch(() => "");
  const key = JSON.stringify({ notice: stop.notice });
  if (before === key) {
    return;
  }
  await writeFile(path, key, { mode: 0o600 }).catch(() => undefined);
  await informed(setup, { kind: "paused", ticket: first.state.ticket, change: number(first.state), why: stop.why });
}

async function paused(setup: TickSetup, runs: readonly Later[], ran: Ran[]): Promise<boolean> {
  const [first] = runs;
  const stop = first === undefined ? ({ kind: "go" } as const) : await stopNow(setup);
  if (stop.kind === "go" || first === undefined) {
    return false;
  }
  const why = heldWords(stop, setup.project);
  setup.log(`no new runs: ${why}`);
  await noticed(setup, stop, first);
  for (const { state, action } of runs) {
    ran.push({ ticket: state.ticket, action, result: { kind: "unavailable", reason: why }, held: true });
  }
  return true;
}

const OUTSIDE_HOURS = "held: outside";

export function runHoursEnd(setup: Pick<TickSetup, "project" | "caps">, ran: readonly Ran[]): string {
  const hours = setup.caps.runHours;
  const held = ran.some((r) => r.result.kind === "unavailable" && r.result.reason.startsWith(OUTSIDE_HOURS));
  return held && hours !== "any"
    ? `run hours are ${hours.text} UTC; run \`agent-factory dispatch ${setup.project}\` again then`
    : "none";
}

function closed(setup: TickSetup, runs: readonly Later[], ran: Ran[]): boolean {
  const hours = setup.caps.runHours;
  if (runs.length === 0 || hours === "any" || openAt(hours, setup.now())) {
    return false;
  }
  const why = `the run hours ${hours.text} (UTC, ${settingName("runHours")})`;
  setup.log(`no new runs: outside ${why}`);
  for (const { state, action } of runs) {
    ran.push({
      ticket: state.ticket,
      action,
      result: { kind: "unavailable", reason: `${OUTSIDE_HOURS} ${why}` },
      held: true,
    });
  }
  return true;
}

async function runPass(setup: TickSetup, later: readonly Later[], ran: Ran[]): Promise<void> {
  const runs = later.filter((l) => RUN_KINDS.has(l.action.kind));
  if (closed(setup, runs, ran)) {
    return;
  }
  await someRuns(setup, later, ran, setup.caps.runsAtOnce);
}

async function someRuns(setup: TickSetup, later: readonly Later[], ran: Ran[], most: number): Promise<void> {
  const pending = later.filter((l) => RUN_KINDS.has(l.action.kind));
  if (most < 1 || pending.length === 0 || (await paused(setup, pending, ran))) {
    return;
  }
  const next = await firstRun(setup, later, ran);
  if (next !== "none") {
    await someRuns(setup, later.slice(next + 1), ran, most - 1);
  }
}

function heldOf(result: Logged | Unavailable): { readonly held?: true } {
  return result.kind === "unavailable" && result.held === true ? { held: true } : {};
}

async function firstRun(setup: TickSetup, later: readonly Later[], ran: Ran[]): Promise<number | "none"> {
  for (const [i, { state, action }] of later.entries()) {
    const pending = runAction(setup, state, action);
    const result = pending === "none" ? "none" : await pending;
    if (result === "none") {
      continue;
    }
    ran.push({ ticket: state.ticket, action, result, ...heldOf(result) });
    logResult(setup, state.ticket, result);
    if (result.kind !== "unavailable") {
      return i;
    }
  }
  return "none";
}

async function actAll(setup: TickSetup, decided: readonly Decided[]): Promise<readonly Ran[]> {
  const ran: Ran[] = [];
  await runPass(setup, await forgePass(setup, decided, ran), ran);
  return ran;
}

type Lock =
  | { readonly kind: "held"; readonly release: () => Promise<void> }
  | { readonly kind: "busy"; readonly reason: string };

export type Guard = { readonly file: string; readonly what: string };
export const PASS_GUARD: Guard = { file: ".lock", what: "pass" };

export async function lock(input: {
  readonly home: string;
  readonly project: string;
  readonly guard?: Guard;
}): Promise<Lock> {
  const guard = input.guard ?? PASS_GUARD;
  const lockPath = join(input.home, "runs", input.project, guard.file);
  const taken = await takeLock(lockPath);
  if (taken.kind === "held") {
    return taken;
  }
  if (taken.kind === "failed") {
    return { kind: "busy", reason: taken.reason };
  }
  return {
    kind: "busy",
    reason:
      taken.holder.kind === "alive"
        ? `another ${guard.what} (pid ${taken.holder.pid}) is running for ${input.project}`
        : `another ${guard.what} holds ${lockPath}`,
  };
}

async function acted(setup: TickSetup, decided: readonly Decided[]): Promise<readonly Ran[]> {
  if (setup.dryRun) {
    decided.forEach((d) =>
      setup.log(
        "kind" in d
          ? `${d.ticket}: broken: ${d.reason} (dry run)`
          : `${d.state.ticket}: ${describe(d.action)} (dry run)`,
      ),
    );
    return [];
  }
  await polled(setup);
  await waitingPinged(waitingOf(setup), flights(setup, decided));
  return actAll(setup, decided);
}

function waitingOf(setup: TickSetup): WaitingSetup {
  return { ...setup, waiting: () => setup.forge.waiting({ label: WAITING_LABEL }) };
}

function flights(setup: TickSetup, decided: readonly Decided[]): (ticket: string) => Flight {
  return (ticket) => (issueTicket(setup, ticket) ? flightOf(decided, ticket) : NO_FLIGHT);
}

function flightOf(decided: readonly Decided[], ticket: string): Flight {
  const flying = decided.find(
    (d): d is Read & { readonly action: Action } => !("kind" in d) && d.state.ticket === ticket,
  );
  return flying === undefined ? NO_FLIGHT : { lane: whoseTurn(flying.action).lane, change: number(flying.state) };
}

async function polled(setup: TickSetup): Promise<void> {
  const last = { at: at(setup), pollMinutes: setup.pollMinutes, forge: setup.forge.name, repo: setup.repo };
  const written = await writeLastPoll({ home: setup.home, project: setup.project, poll: last });
  if (written.kind === "failed") {
    setup.log(`the last-poll time was not written: ${written.reason}`);
  }
}

async function pruned(setup: TickSetup): Promise<void> {
  const gone = await pruneTraces({ home: setup.home, project: setup.project, now: setup.now() });
  for (const problem of gone.problems) {
    setup.log(problem);
  }
}

export async function tick(setup: TickSetup): Promise<Result<readonly Ran[]>> {
  if (!plainName(setup.project)) {
    return { kind: "failed", reason: `the project must be a plain name, got ${JSON.stringify(setup.project)}` };
  }
  const held = await lock({ home: setup.home, project: setup.project });
  if (held.kind === "busy") {
    return { kind: "failed", reason: held.reason };
  }
  const locked: TickSetup = { ...setup, passLock: held };
  try {
    await pruned(locked);
    const decided = await decideAll(locked);
    if (decided.kind === "failed") {
      return decided;
    }
    return { kind: "ok", value: await acted(locked, decided.value) };
  } finally {
    await held.release();
  }
}

export type WaitingRun = { readonly kind: "ran"; readonly waits: readonly WaitingRan[] } | { readonly kind: "busy" };

export async function waitingPass(setup: TickSetup): Promise<Result<WaitingRun>> {
  if (!plainName(setup.project)) {
    return { kind: "failed", reason: `the project must be a plain name, got ${JSON.stringify(setup.project)}` };
  }
  const held = await lock({ home: setup.home, project: setup.project });
  if (held.kind === "busy") {
    return { kind: "ok", value: { kind: "busy" } };
  }
  try {
    const waits = setup.dryRun ? await dryWaits(setup) : await waitsPinged(setup);
    return waits.kind === "ok" ? { kind: "ok", value: { kind: "ran", waits: waits.value } } : waits;
  } finally {
    await held.release();
  }
}

async function waitsPinged(setup: TickSetup): Promise<Result<readonly WaitingRan[]>> {
  const decided = await decideAll(setup);
  return decided.kind === "ok" ? waitingPinged(waitingOf(setup), flights(setup, decided.value)) : decided;
}

async function dryWaits(setup: TickSetup): Promise<Result<readonly WaitingRan[]>> {
  const read = await waitingLabels(waitingOf(setup));
  return read.kind === "ok"
    ? { kind: "ok", value: read.value.map((w) => ({ ticket: String(w.number), title: w.title, outcome: "dry-run" })) }
    : read;
}
