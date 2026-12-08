// state — reads what one pass knows about each ticket and decides it (decideAll). The ticket list is every ticket with
// a START record, an approval record, or a factory/<ticket> PR, less each one whose merge is recorded and that the git
// host lists no change for (reconciled.ts). For each one it reads the human's word (START, approval, waiver,
// review-again), the run records, the PR and its quarantined checks, the design review's state and the blockers, and
// hands that TicketState to the table (table.ts). A ticket it cannot read is "broken", never skipped. A red head's
// failed jobs are read once: a quarantine that holds every one reads as passed; else they are sorted (red-gate.ts),
// and a read that fails leaves the red unsorted, so it goes to the implementer as before.

import { heldBy, quarantineLine, type Held, type Quarantined } from "../process/quarantine.js";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  approvalState,
  currentSpec,
  type ApprovalRecord,
  type Current,
  type Where as ApprovalWhere,
} from "../approval.js";
import type { Result } from "../forge/api.js";
import { poll, type MergedLine, type OpenLine } from "../poll.js";
import { needsApproval, needsQa, needsTestFirst, plannedCheck, raisedWhy, type LaneProps } from "../lane.js";
import { plainName, type Lane, type Spec } from "../spec.js";
import { readStart, type StartRecord } from "../start.js";
import { readWaiver } from "../waiver.js";
import { readReviewAgain, type ReviewAgainRecord } from "../review-again.js";
import { readRecords, summarize, type Event, type Summary } from "./records.js";
import { type HeldLock } from "../lock.js";
import { blockersView, withIssue, type Blocker, type BlockersView, type BlockerState } from "./blockers.js";
import type { BranchState, FailedJob } from "../forge/types.js";
import { sortRed, UNSORTED, type RedSort } from "./red-gate.js";
import { designView, type DesignView } from "./design.js";
import { needsDesignReview } from "../lane.js";
import { approvalKey, legacyKey } from "./shared.js";
import { reconciled } from "./reconciled.js";
import { seenLines } from "./seen.js";
import { BRANCH_PREFIX } from "./steps.js";
import { DEFAULT_CI_WAIT_MINUTES } from "./ci-wait.js";
import {
  decide,
  goAt,
  type Action,
  type ApprovalView,
  type ChangeView,
  type TicketState,
  type WaiverView,
  type Waiting,
  startedIn,
} from "./table.js";
import type { TickSetup } from "./tick.js";

export function asideOf(setup: TickSetup): { readonly setAside?: HeldLock } {
  return setup.passLock === undefined ? {} : { setAside: setup.passLock };
}

export type Decision = { readonly ticket: string; readonly action: Action };

async function namesIn(dir: string): Promise<readonly string[]> {
  const files = await readdir(dir).catch(() => [] as string[]);
  return files.filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -".json".length));
}

async function ticketNames(setup: TickSetup, lines: readonly (OpenLine | MergedLine)[]): Promise<readonly string[]> {
  const started = await namesIn(join(setup.home, "starts", setup.project));
  const approved = await namesIn(join(setup.home, "approvals", setup.project));
  const onForge = lines
    .filter((l) => l.branch.startsWith(BRANCH_PREFIX) && !l.fork)
    .map((l) => l.branch.slice(BRANCH_PREFIX.length));
  const names = [...new Set([...started, ...approved, ...onForge])].filter(plainName).toSorted();
  return inFlight(setup, names, new Set(onForge));
}

async function inFlight(
  setup: TickSetup,
  names: readonly string[],
  onForge: ReadonlySet<string>,
): Promise<readonly string[]> {
  const kept: string[] = [];
  for (const ticket of names) {
    if (onForge.has(ticket) || !(await reconciled({ home: setup.home, project: setup.project, ticket }))) {
      kept.push(ticket);
    }
  }
  return kept;
}

type Said = {
  readonly view: ApprovalView;
  readonly record: ApprovalRecord | "none";
  readonly blockedBy?: readonly string[];
};

function newest(a: string, b: string): string {
  return Date.parse(b) > Date.parse(a) ? b : a;
}

function approvedView(
  approval: ApprovalRecord,
  lane: Lane,
  started: StartRecord | "none",
  lanes: readonly LaneProps[] | undefined,
): ApprovalView {
  return started === "none"
    ? { kind: "unstarted" }
    : {
        kind: "approved",
        at: newest(approval.at, started.at),
        lane,
        testFirst: needsTestFirst(lane, lanes),
        qa: needsQa(lane, lanes),
      };
}

async function startedView(
  setup: TickSetup,
  ticket: string,
  started: StartRecord,
  stale: boolean,
): Promise<ApprovalView> {
  const spec = await currentSpec(ticketAt(setup, ticket));
  if (spec.kind !== "spec") {
    return { kind: "unwritten" };
  }
  const { lane } = spec.spec;
  if (!needsApproval(lane, setup.lanes)) {
    return {
      kind: "started",
      at: started.at,
      lane,
      testFirst: needsTestFirst(lane, setup.lanes),
      qa: needsQa(lane, setup.lanes),
    };
  }
  return stale ? { kind: "stale", started: true } : { kind: "unapproved", lane };
}

export async function startOf(setup: TickSetup, ticket: string): Promise<Result<StartRecord | "none">> {
  const stored = await readStart({ home: setup.home, project: setup.project, ticket });
  if (stored.kind === "refused") {
    return { kind: "failed", reason: `${ticket}: ${stored.reason}` };
  }
  return { kind: "ok", value: stored.kind === "record" ? stored.record : "none" };
}

async function unapprovedSaid(
  setup: TickSetup,
  ticket: string,
  started: StartRecord | "none",
  stale: boolean,
): Promise<Result<Said>> {
  const view: ApprovalView =
    started === "none"
      ? stale
        ? { kind: "stale", started: false }
        : { kind: "missing" }
      : await startedView(setup, ticket, started, stale);
  return { kind: "ok", value: { view, record: "none" } };
}

async function plannedView(setup: TickSetup, ticket: string, said: Said, spec: Spec): Promise<Result<Said>> {
  const raise = await plannedCheck({ home: setup.home, project: setup.project, spec });
  if (raise.kind === "failed") {
    return { kind: "failed", reason: `${ticket}: ${raise.reason}` };
  }
  return raise.value.kind === "raised"
    ? { kind: "ok", value: { ...said, view: raise.value } }
    : { kind: "ok", value: said };
}

async function saidOf(setup: TickSetup, ticket: string): Promise<Result<Said>> {
  const said = await humanSaid(setup, ticket);
  const go = said.kind === "ok" && goAt(said.value.view) !== "";
  if (!go) {
    return said;
  }
  const spec = await currentSpec(ticketAt(setup, ticket));
  return spec.kind === "spec"
    ? plannedView(setup, ticket, { ...said.value, blockedBy: spec.spec.blockedBy }, spec.spec)
    : said;
}

async function humanSaid(setup: TickSetup, ticket: string): Promise<Result<Said>> {
  const started = await startOf(setup, ticket);
  if (started.kind === "failed") {
    return started;
  }
  const state = await approvalState(ticketAt(setup, ticket));
  if (state.kind === "approved") {
    const view = approvedView(state.record, state.spec.lane, started.value, setup.lanes);
    return { kind: "ok", value: { view, record: state.record } };
  }
  return state.kind === "refused"
    ? { kind: "failed", reason: `${ticket}: ${state.reason}` }
    : unapprovedSaid(setup, ticket, started.value, state.kind === "stale");
}

function changeOf(ticket: string, lines: readonly (OpenLine | MergedLine)[]): ChangeView {
  const ours = lines.filter((l) => l.branch === `${BRANCH_PREFIX}${ticket}` && !l.fork);
  const opened = ours.filter((l): l is OpenLine => l.kind === "open");
  const pick: readonly (OpenLine | MergedLine)[] = opened.length > 0 ? opened : ours;
  const [only] = pick;
  if (only === undefined) {
    return { kind: "none" };
  }
  if (pick.length > 1) {
    return { kind: "many", numbers: pick.map((l) => l.number) };
  }
  return only.kind === "open" ? { kind: "open", line: only } : { kind: "merged", line: only };
}

type Gated = { readonly change: ChangeView; readonly red?: RedSort };

async function gated(setup: TickSetup, ticket: string, change: ChangeView): Promise<Gated> {
  if (!redOpen(change)) {
    return { change };
  }
  const jobs = await setup.forge.failedJobs({ number: change.line.number, head: change.line.head });
  return jobs.kind === "ok" ? redRead(setup, ticket, change, jobs.value) : { change, red: UNSORTED };
}

function redRead(
  setup: TickSetup,
  ticket: string,
  change: Extract<ChangeView, { kind: "open" }>,
  jobs: readonly FailedJob[],
): Gated {
  const held = heldAt(setup, jobs, setup.quarantine ?? []);
  if (held.kind === "blocks") {
    return { change, red: sortRed(jobs, setup.infraExit ?? []) };
  }
  setup.log(`${ticket}: ${quarantineLine(held.shown)}`);
  return { change: { kind: "open", line: { ...change.line, pipeline: { kind: "success" }, quarantined: held.shown } } };
}

function redOpen(change: ChangeView): change is Extract<ChangeView, { kind: "open" }> {
  return change.kind === "open" && change.line.pipeline.kind === "failed";
}

function heldAt(setup: TickSetup, jobs: readonly FailedJob[], list: readonly Quarantined[]): Held {
  return list.length === 0
    ? { kind: "blocks" }
    : heldBy(
        jobs.map((j) => j.name),
        list,
        setup.now(),
      );
}

function redField(red: RedSort | undefined): { readonly red?: RedSort } {
  return red === undefined ? {} : { red };
}

async function waiverOf(setup: TickSetup, ticket: string): Promise<Result<WaiverView>> {
  const stored = await readWaiver({ home: setup.home, project: setup.project, ticket });
  if (stored.kind === "refused") {
    return { kind: "failed", reason: `${ticket}: ${stored.reason}` };
  }
  return {
    kind: "ok",
    value:
      stored.kind === "record" ? { kind: "waived", head: stored.record.head, at: stored.record.at } : { kind: "none" },
  };
}

async function againOf(setup: TickSetup, ticket: string): Promise<Result<ReviewAgainRecord | "none">> {
  const stored = await readReviewAgain({ home: setup.home, project: setup.project, ticket });
  if (stored.kind === "refused") {
    return { kind: "failed", reason: `${ticket}: ${stored.reason}` };
  }
  return { kind: "ok", value: stored.kind === "record" ? stored.record : "none" };
}

type Words = { readonly waiver: WaiverView; readonly again: ReviewAgainRecord | "none" };

async function wordsOf(setup: TickSetup, ticket: string): Promise<Result<Words>> {
  const waiver = await waiverOf(setup, ticket);
  const again = await againOf(setup, ticket);
  if (waiver.kind === "failed") {
    return waiver;
  }
  return again.kind === "failed" ? again : { kind: "ok", value: { waiver: waiver.value, again: again.value } };
}

export function writerHeadOf(runs: Summary): string {
  return runs.lastWriter.kind === "ended" ? runs.lastWriter.head : "";
}

function withSeen(input: {
  readonly events: readonly Event[];
  readonly change: ChangeView;
  readonly approved: ApprovalRecord | "none";
  readonly since: string;
}): readonly Event[] {
  const { events, change, approved } = input;
  if (change.kind !== "open") {
    return events;
  }
  const head = writerHeadOf(summarize({ events, since: input.since }));
  return [...events, ...seenLines({ events, ours: change.line.ours ?? [], approved, head })];
}

function sharedBefore(events: readonly Event[], approved: ApprovalRecord | "none"): boolean {
  const keys = approved === "none" ? [] : [approvalKey(approved), legacyKey(approved)];
  return events.some((e) => e.kind === "shared" && keys.includes(e.approval));
}

const DESIGN_KINDS: ReadonlySet<ApprovalView["kind"]> = new Set(["unapproved", "stale", "approved"]);

async function designDue(setup: TickSetup, ticket: string, said: Said): Promise<Current | "off"> {
  if (!DESIGN_KINDS.has(said.view.kind) || !startedIn(said.view)) {
    return "off";
  }
  const spec = await currentSpec(ticketAt(setup, ticket));
  return spec.kind === "spec" && needsDesignReview(spec.spec.lane, setup.lanes) ? spec : "off";
}

type DesignReads = { readonly events: readonly Event[]; readonly again: ReviewAgainRecord | "none" };

async function designOf(setup: TickSetup, ticket: string, said: Said, reads: DesignReads): Promise<DesignView> {
  const spec = await designDue(setup, ticket, said);
  if (spec === "off" || spec.kind !== "spec") {
    return { kind: "off" };
  }
  const approvedAt = said.record === "none" ? "" : said.record.at;
  return designView({
    events: reads.events,
    spec: spec.spec.hash,
    read: { lane: spec.spec.lane, planned: spec.spec.planned },
    raised: await raisedOf(setup, spec.spec),
    approvedAt,
    again: reads.again === "none" ? "" : reads.again.spec_hash,
    now: setup.now(),
  });
}

async function raisedOf(setup: TickSetup, spec: Spec): Promise<Waiting | "none"> {
  const raise = await plannedCheck({ home: setup.home, project: setup.project, spec });
  if (raise.kind === "failed") {
    return { wait: "lane-check-failed", why: `the lane check failed, so no design review runs: ${raise.reason}` };
  }
  return raise.value.kind === "raised" ? { wait: "lane-raised", why: raisedWhy(raise.value) } : "none";
}

const MOST_BLOCKER_SPECS = 50;

async function blockedByOf(setup: TickSetup, ticket: string): Promise<readonly string[]> {
  const spec = await currentSpec(ticketAt(setup, ticket));
  return spec.kind === "spec" ? spec.spec.blockedBy : [];
}

async function specsBehind(
  setup: TickSetup,
  start: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]>> {
  const seen = new Map<string, readonly string[]>();
  const queue = start.filter(plainName);
  while (queue.length > 0 && seen.size < MOST_BLOCKER_SPECS) {
    const next = queue.shift() ?? "";
    if (!seen.has(next)) {
      const behind = await blockedByOf(setup, next);
      seen.set(next, behind);
      queue.push(...behind.filter(plainName));
    }
  }
  return seen;
}

function building(runs: Summary, change: ChangeView): boolean {
  return runs.lastWriter.kind !== "none" || change.kind !== "none";
}

type BlockerRead = { readonly state: BlockerState; readonly unread?: string };

async function blockerState(setup: TickSetup, ticket: string): Promise<BlockerRead> {
  const read = await setup.forge.branchState({ branch: `${BRANCH_PREFIX}${ticket}` });
  if (read.kind === "failed") {
    return { state: "none", unread: read.reason };
  }
  const branch = read.value;
  return branch === "merged" || !issueTicket(setup, ticket)
    ? { state: branch }
    : issueBlocker(setup, Number(ticket), branch);
}

export function issueTicket(setup: TickSetup, ticket: string): boolean {
  return setup.specs?.kind === "issue" && ISSUE_NUMBER.test(ticket);
}

const ISSUE_NUMBER = /^[1-9]\d{0,9}$/;

async function issueBlocker(setup: TickSetup, issue: number, branch: BranchState): Promise<BlockerRead> {
  const read = await setup.forge.issueState({ number: issue });
  return read.kind === "ok" ? { state: withIssue(branch, read.value) } : { state: branch, unread: read.reason };
}

async function blockersOf(
  setup: TickSetup,
  ticket: string,
  said: Said,
  now: { readonly runs: Summary; readonly change: ChangeView },
): Promise<BlockersView> {
  const blockedBy = building(now.runs, now.change) ? [] : (said.blockedBy ?? []);
  if (blockedBy.length === 0 || blockedBy.includes(ticket)) {
    return blockersView(ticket, blockedBy, []);
  }
  return blockersView(ticket, blockedBy, await blockersRead(setup, blockedBy));
}

async function blockersRead(setup: TickSetup, blockedBy: readonly string[]): Promise<readonly Blocker[]> {
  const read: Blocker[] = [];
  for (const [b, list] of await specsBehind(setup, blockedBy)) {
    const state: BlockerRead = blockedBy.includes(b) ? await blockerState(setup, b) : { state: "none" };
    read.push({ ticket: b, ...state, blockedBy: list });
  }
  return read;
}

function blockersField(blockers: BlockersView): { readonly blockers?: BlockersView } {
  return blockers.kind === "none" ? {} : { blockers };
}

export function programsField(setup: TickSetup): { readonly programs?: readonly string[] } {
  return setup.readyPrograms === undefined ? {} : { programs: setup.readyPrograms };
}

export type Read = {
  readonly state: TicketState;
  readonly approved: ApprovalRecord | "none";
  readonly again: ReviewAgainRecord | "none";
  readonly shared: boolean;
};

function ciWaitOf(setup: TickSetup): number {
  return setup.ciWaitMinutes ?? DEFAULT_CI_WAIT_MINUTES;
}

async function stateOf(
  setup: TickSetup,
  ticket: string,
  lines: readonly (OpenLine | MergedLine)[],
): Promise<Result<Read>> {
  const said = await saidOf(setup, ticket);
  if (said.kind === "failed") {
    return said;
  }
  const events = await readRecords(
    { home: setup.home, project: setup.project, ticket },
    { warn: setup.log, ...asideOf(setup) },
  );
  if (events.kind === "failed") {
    return events;
  }
  const words = await wordsOf(setup, ticket);
  if (words.kind === "failed") {
    return words;
  }
  const { waiver, again } = words.value;
  const since = goAt(said.value.view) || "1970-01-01T00:00:00Z";
  const { change, red } = await gated(setup, ticket, changeOf(ticket, lines));
  const approved = said.value.record;
  const known = withSeen({ events: events.value, change, approved, since });
  const runs = summarize({ events: known, since });
  const design = await designOf(setup, ticket, said.value, { events: events.value, again });
  const blockers = await blockersOf(setup, ticket, said.value, { runs, change });
  return {
    kind: "ok",
    value: {
      state: {
        ticket,
        gate: setup.gate,
        approval: said.value.view,
        waiver,
        change,
        runs,
        now: setup.now(),
        quietMinutes: setup.quietMinutes,
        ciWaitMinutes: ciWaitOf(setup),
        caps: setup.caps,
        design,
        ...blockersField(blockers),
        ...programsField(setup),
        ...redField(red),
      },
      approved,
      again,
      shared: sharedBefore(known, approved),
    },
  };
}

export type Decided =
  | (Read & { readonly action: Action })
  | { readonly kind: "broken"; readonly ticket: string; readonly reason: string };

export async function decideAll(setup: TickSetup): Promise<Result<readonly Decided[]>> {
  const lines = await poll({ forge: setup.forge, label: setup.label });
  if (lines.kind === "failed") {
    return lines;
  }
  const out: Decided[] = [];
  for (const ticket of await ticketNames(setup, lines.value)) {
    const read = await stateOf(setup, ticket, lines.value);
    out.push(
      read.kind === "ok"
        ? { ...read.value, action: decide(read.value.state) }
        : { kind: "broken", ticket, reason: read.reason },
    );
  }
  return { kind: "ok", value: out };
}

export function ticketAt(setup: TickSetup, ticket: string): ApprovalWhere {
  return {
    home: setup.home,
    project: setup.project,
    ticket,
    ...(setup.specs === undefined ? {} : { store: setup.specs }),
  };
}
