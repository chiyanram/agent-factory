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
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type ApprovalRecord } from "../approval.js";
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
import { type LaneProps } from "../lane.js";
import { plainName, type SpecStore } from "../spec.js";
import { type StartRecord } from "../start.js";
import { type ReviewAgainRecord } from "../review-again.js";
import { modeOf, readRecords, record, type Event, type Where } from "./records.js";
import type { Kind } from "./event.js";
import type { Via } from "../human-record.js";
import { takeLock, type HeldLock } from "../lock.js";
import { writeLastPoll } from "./last-poll.js";
import { timelineOf } from "./timeline.js";
import { whoseTurn } from "./next-step.js";
import { at, number, say, where } from "./pass-ticket.js";
import { handOverRun } from "./hand-over.js";
import { informed, turnPinged } from "./pings.js";
import { runDesign, runReady, runReview, runVerify, runWriter } from "./run.js";
import { decideAll, issueTicket, startOf, type Decided, type Read } from "./state.js";
import { heldWords, projectStop, type Caps, type Stop } from "./caps.js";
import { openAt } from "./hours.js";
import { settingName } from "../settings/machine.js";
import { readSpends } from "./usage.js";
import { approvalKey, sharedNote } from "./shared.js";
import { type Steps, type Unavailable } from "./steps.js";
import { type Action, type Gate, type TicketState } from "./table.js";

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
