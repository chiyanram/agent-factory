// orchestrator-loop — the orchestrator loop (#305): a human's command starts it, and it
// ends by itself; nothing runs when nothing is in flight. Run as a service (`dispatch <project> --service`) it does
// not end there: see "As a service" below.
//
// `agent-factory dispatch <project>` (no --once) runs one locked pass (tick.ts), then decides every ticket again, from
// the same records and the same table the pass uses, and asks the table whether any ticket is in flight (inFlight in
// table.ts). None is: the loop ends. One is: it runs the next pass at once after a pass that ran a step or wrote to the
// git host, and else waits the poll interval (poll.minutes). So a loop with no ticket in flight ends after its first
// pass, with no wait, and one whose last ticket asked a person, stopped at needs-human, was merged or closed, or waits
// on a human's approval ends right after the pass that saw it.
// The loop never opens a ticket (P8): the ticket list is a human's START and approval records and the factory/<ticket>
// PRs, less the merged ones, as in every pass. Caps, run hours and runs at once hold in each pass, as they do in a pass
// by hand.
//
// The loop holds <home>/runs/<project>/loop.pid while it runs (a lock, as a pass's): a second loop for the project is
// refused, and `status` reads the file to tell whether a loop is meant to be running. The loop removes it when it
// ends; a loop that died (a crash, a reboot) leaves it, so status flags the stopped loop as LATE, and the next
// `dispatch` takes it over. A laptop that sleeps stops the loop with it; it carries on from the records when it wakes.
// Once it holds the file, and before its first pass, the loop removes what a dead run left: the runners and the run
// folders no live run owns (sweep.ts). It does that once, at its start, never between passes.
//
// A loop never waits on what only a person can change. A pass that starts no run because every run it could start is
// held back, by a step that is not set up (the writer's runner, the ready check's) or by a cap (the project's day, the
// window's share) or by the run hours, ends the loop after that pass, with why and what to do: set the step up, or run `dispatch`
// again tomorrow, or once the window has room. The loop writes how it ended to <home>/runs/<project>/loop-end.json, and
// `status` shows a loop that ended that way.
//
// A pass that fails (the git host is down, a pass by hand holds the pass lock) is printed, and the loop tries again
// after the poll interval; MAX_FAILED_PASSES failures in a row end it, so it never spins on a broken setup (P7). A pass
// that failed on the git host's rate limit names the time the limit lasts until (api.ts), and the next pass waits for
// that time when it is later than the poll interval, so the loop never asks a rate-limited git host again early.
//
// A ticket the provider's usage limit parked is in flight: the factory runs it again after the reset. When every
// ticket in flight is parked, the next pass waits until the earliest reset, never less than the poll interval, so the
// loop neither ends on a wait no person has to act on nor reads the git host every poll interval for hours.
//
// The loop sleeps only on what is outside the factory: CI running, a person, a hold. After a pass that ran a
// step itself (a writer, ready check, review, local verifier or design run) or wrote to the git host (a label, a note, a
// ping), what it did may have made the next step due, so the next pass starts at once and reads the git host again.
// It still sleeps the poll interval when every step the pass ran failed the same way as in the pass before, so a
// broken step never spins, and until the git host's rate limit is over when an action met one. A pass that only
// recorded a hold or a blocker read the git host did not answer also waits the poll interval. The log says what the loop waits on:
// "in flight: 4 (waiting on CI); next pass in 5 min", or "in flight: 4; next pass now".
//
// As a service. On a machine that works tickets all day, a loop that ended would wait for a person to type `dispatch`
// after every step only a person can take: an answer on the git host, a blocker merged, a cap or the run hours
// opening again, none of which passes a door that would start the loop. With `service` set the loop waits the poll
// interval where it would have ended (no ticket in flight, or every run held back) and runs a pass again, so the
// ticket moves on the first pass after the person acted. It listens; it starts nothing (P8): each pass still acts only
// on tickets a person STARTed, and a pass with none in flight runs no step and writes nothing to the git host. A pass
// does not print a line the pass before it printed (said-once.ts), so a quiet wait adds nothing to the log.
// MAX_FAILED_PASSES failures in a row still end it, so a broken setup never spins (P7); whatever runs the service
// starts it again after a wait. A door ends a wait early (wake.ts), but never a firm one: the wait after a failed pass
// and the wait for the git host's rate limit.
//
// A pass reads the git host's changes once to act and once more to look (decideAll after tick). When the pass did
// nothing (no forge action and no run started: every ticket waits or is held), nothing it did can have moved a
// ticket, so the look reuses the first read instead of asking the git host again; the factory's login is read once a
// pass (readOnce).

import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { rateLimitedUntil, type Result } from "../forge/api.js";
import type { Forge } from "../forge/types.js";
import { plainName } from "../spec.js";
import { LOOP_END_FILE, LOOP_PID_FILE, type LoopEnded } from "./last-poll.js";
import { inFlight, type WaitKind } from "./table.js";
import { PARK_WAIT } from "./park.js";
import { turnDue } from "./turn-ping.js";
import { decideAll, type Decided } from "./state.js";
import { runHoursEnd } from "./schedule.js";
import { againWords } from "./caps.js";
import { lock, type Guard } from "./pass-lock.js";
import { RUN_KINDS, tick, type Ran, type TickSetup } from "./tick.js";
import { holder } from "../lock.js";
import { saidOnce } from "./said-once.js";
import { clearWake, type Rest } from "./wake.js";

export const LOOP_GUARD: Guard = { file: LOOP_PID_FILE, what: "orchestrator loop" };
export const MAX_FAILED_PASSES = 3;

export type LoopSetup = {
  readonly home: string;
  readonly project: string;
  readonly pollMinutes: number;
  readonly service: boolean;
  readonly setup: () => Promise<Result<TickSetup>>;
  readonly sweep: () => Promise<void>;
  readonly sleep: Rest;
  readonly log: (line: string) => void;
  readonly now: () => number;
};

export type LoopEnd = {
  readonly passes: number;
  readonly failedActions: boolean;
  readonly held: readonly string[];
};

const STEP_NAMES: Readonly<Record<string, string>> = {
  writer: "the writer",
  ready: "the ready check",
  review: "the automated review",
  verify: "the local verifier",
};

export function heldBack(
  setup: Pick<TickSetup, "project" | "caps" | "service">,
  ran: readonly Ran[],
): readonly string[] {
  const runs = ran.filter((r) => RUN_KINDS.has(r.action.kind));
  if (runs.length === 0 || runs.some((r) => r.result.kind !== "unavailable")) {
    return [];
  }
  const closed = runHoursEnd(setup, ran);
  return closed === "none" ? heldWhy(runs, againWords(setup.project, setup.service)) : [closed];
}

function heldWhy(runs: readonly Ran[], again: string): readonly string[] {
  const why = runs.map((r) => {
    const reason = r.result.kind === "unavailable" ? r.result.reason : "";
    const step = STEP_NAMES[r.action.kind] ?? r.action.kind;
    return r.held === true ? reason : `${step} is not set up: ${reason}; set it up, then ${again}`;
  });
  return [...new Set(why)];
}

export function loopFile(home: string, project: string): string {
  return join(home, "runs", project, LOOP_GUARD.file);
}

export async function loopRunning(input: {
  readonly home: string;
  readonly project: string;
}): Promise<number | "none"> {
  const found = await holder(loopFile(input.home, input.project), Date.now());
  return found.kind === "alive" ? found.pid : "none";
}

export function flying(decided: readonly Decided[]): readonly string[] {
  return decided.flatMap((d) =>
    "kind" in d || !(inFlight(d.state) || turnDue(d.state, d.action)) ? [] : [d.state.ticket],
  );
}

export type Waited = { readonly said: string; readonly parkedUntil: number | "none" };

function waitedOf(d: Exclude<Decided, { readonly kind: "broken" }>, wait: WaitKind, why: string): Waited {
  const parked = d.state.runs.parked;
  return {
    said: wait === "ci" ? "waiting on CI" : `waiting: ${why}`,
    parkedUntil: wait === "usage-limit" && parked.kind === "parked" ? Date.parse(parked.until) : "none",
  };
}

export function waitingOn(decided: readonly Decided[]): ReadonlyMap<string, Waited> {
  return new Map(
    decided.flatMap((d) =>
      "kind" in d || d.action.kind !== "wait" || !inFlight(d.state)
        ? []
        : [[d.state.ticket, waitedOf(d, d.action.wait, d.action.why)] as const],
    ),
  );
}

type Step = {
  readonly kind: "pass";
  readonly ran: readonly Ran[];
  readonly flying: readonly string[];
  readonly waits: ReadonlyMap<string, Waited>;
  readonly setup: TickSetup;
};

export type Pace =
  | { readonly kind: "now" }
  | { readonly kind: "sleep"; readonly repeated: ReadonlySet<string> }
  | { readonly kind: "limited"; readonly until: number };

export function failureOf(r: Ran): string {
  return r.result.kind === "failed" ? `${r.ticket} ${r.action.kind}: ${r.result.reason}` : "none";
}

const RECORD_ONLY: ReadonlySet<Ran["action"]["kind"]> = new Set(["wait", "held", "blockers-unread"]);

export function pace(ran: readonly Ran[], before: ReadonlySet<string>): Pace {
  const limits = ran.flatMap((r) => {
    const until = r.result.kind === "failed" ? rateLimitedUntil(r.result.reason) : "none";
    return until === "none" ? [] : [until];
  });
  if (limits.length > 0) {
    return { kind: "limited", until: Math.max(...limits) };
  }
  const acted = ran.filter((r) => !RECORD_ONLY.has(r.action.kind) && r.result.kind !== "unavailable");
  const fresh = acted.some((r) => r.result.kind === "ok" || !before.has(failureOf(r)));
  return fresh
    ? { kind: "now" }
    : { kind: "sleep", repeated: new Set(acted.filter((r) => before.has(failureOf(r))).map((r) => r.ticket)) };
}

export function readOnce(forge: Forge): { readonly forge: Forge; readonly forget: () => void } {
  let login: Awaited<ReturnType<Forge["me"]>> | "none" = "none";
  const me: Forge["me"] = async () => {
    if (login === "none") {
      const read = await forge.me();
      login = read.kind === "ok" ? read : "none";
      return read;
    }
    return login;
  };
  let kept: Awaited<ReturnType<Forge["changes"]>> | "none" = "none";
  const forget = (): void => {
    kept = "none";
  };
  const changes: Forge["changes"] = async (input) => {
    if (kept !== "none") {
      return kept;
    }
    const read = await forge.changes(input);
    kept = read.kind === "ok" ? read : "none";
    return read;
  };
  const wrote =
    <I, O>(write: (input: I) => Promise<O>) =>
    (input: I): Promise<O> => {
      forget();
      return write(input);
    };
  return {
    forge: {
      ...forge,
      me,
      changes,
      addLabel: wrote((i) => forge.addLabel(i)),
      removeLabel: wrote((i) => forge.removeLabel(i)),
      note: wrote((i) => forge.note(i)),
      setBody: wrote((i) => forge.setBody(i)),
      lineFinding: wrote((i) => forge.lineFinding(i)),
      status: wrote((i) => forge.status(i)),
      openChange: wrote((i) => forge.openChange(i)),
    },
    forget,
  };
}

async function passAndLook(loop: LoopSetup): Promise<Result<Step>> {
  const setup = await loop.setup();
  if (setup.kind === "failed") {
    return setup;
  }
  const once = readOnce(setup.value.forge);
  const pass = { ...setup.value, forge: once.forge };
  const ran = await tick(pass);
  if (ran.kind === "failed") {
    return ran;
  }
  if (ran.value.some((r) => r.result.kind !== "unavailable")) {
    once.forget();
  }
  const decided = await decideAll(pass);
  if (decided.kind === "failed") {
    return decided;
  }
  const value = { ran: ran.value, flying: flying(decided.value), waits: waitingOn(decided.value), setup: setup.value };
  return { kind: "ok", value: { kind: "pass", ...value } };
}

type Count = {
  passes: number;
  failedInRow: number;
  failedActions: boolean;
  held: readonly string[];
  failed: ReadonlySet<string>;
};

type After = "end" | "failed" | { readonly wait: number; readonly firm?: true };

function next(loop: LoopSetup, count: Count, step: Result<Step>): After {
  count.passes += 1;
  if (step.kind === "failed") {
    return failedPass(loop, count, step.reason);
  }
  count.failedInRow = 0;
  count.failedActions ||= step.value.ran.some((r) => r.result.kind === "failed");
  const before = count.failed;
  count.failed = new Set(step.value.ran.map(failureOf).filter((f) => f !== "none"));
  const after = afterPass(loop, count, step.value);
  if (after === "idle") {
    return { wait: loop.pollMinutes * 60_000 };
  }
  return after === "end" ? "end" : paced(loop, step.value, pace(step.value.ran, before));
}

export function parkedUntil(step: Pick<Step, "flying" | "waits">): number | "none" {
  const resets = step.flying.map((t) => step.waits.get(t)?.parkedUntil ?? "none");
  const known = resets.filter((r): r is number => r !== "none" && !Number.isNaN(r));
  return resets.length > 0 && known.length === resets.length ? Math.min(...known) : "none";
}

function paced(loop: LoopSetup, step: Step, how: Pace): After {
  if (how.kind === "now") {
    loop.log(`in flight: ${step.flying.join(", ")}; next pass now`);
    return { wait: 0 };
  }
  const poll = loop.pollMinutes * 60_000;
  if (how.kind === "limited") {
    const wait = Math.max(poll, how.until - loop.now());
    const until = new Date(how.until).toISOString();
    loop.log(
      `in flight: ${step.flying.join(", ")}; the git host's rate limit lasts until ${until}; next pass in ${Math.ceil(wait / 60_000)} min, when the rate limit is over`,
    );
    return { wait, firm: true };
  }
  const reset = parkedUntil(step);
  if (reset !== "none") {
    const wait = Math.max(poll, reset - loop.now());
    loop.log(
      `in flight: ${step.flying.join(", ")}; ${PARK_WAIT} ${new Date(reset).toISOString().replace(".000Z", "Z")}; next pass in ${Math.ceil(wait / 60_000)} min, when it resets`,
    );
    return { wait };
  }
  const named = step.flying.map((t) => {
    const why = how.repeated.has(t) ? "its step failed the same way twice in a row" : (step.waits.get(t)?.said ?? "");
    return why === "" ? t : `${t} (${why})`;
  });
  loop.log(`in flight: ${named.join(", ")}; next pass in ${loop.pollMinutes} min`);
  return { wait: poll };
}

function failedPass(loop: LoopSetup, count: Count, reason: string): After {
  count.failedInRow += 1;
  const until = rateLimitedUntil(reason);
  const poll = loop.pollMinutes * 60_000;
  if (until === "none") {
    loop.log(`pass ${count.passes} failed: ${reason}`);
    return count.failedInRow >= MAX_FAILED_PASSES ? "failed" : { wait: poll, firm: true };
  }
  loop.log(
    `pass ${count.passes} failed: ${reason}; the git host's rate limit lasts until ${new Date(until).toISOString()}`,
  );
  if (count.failedInRow >= MAX_FAILED_PASSES) {
    return "failed";
  }
  const wait = Math.max(poll, until - loop.now());
  loop.log(`next pass in ${Math.ceil(wait / 60_000)} min, when the rate limit is over`);
  return { wait, firm: true };
}

function nothingInFlight(loop: LoopSetup): "end" | "idle" {
  if (loop.service) {
    loop.log(`no ticket is in flight; next pass in ${loop.pollMinutes} min`);
    return "idle";
  }
  loop.log("no ticket is in flight; the orchestrator loop ends");
  return "end";
}

function nothingStarted(loop: LoopSetup, why: string): "end" | "wait" {
  if (loop.service) {
    loop.log(`no run could start: ${why}`);
    return "wait";
  }
  loop.log(`no run could start; the orchestrator loop ends: ${why}`);
  return "end";
}

function afterPass(loop: LoopSetup, count: Count, step: Step): "end" | "wait" | "idle" {
  if (step.flying.length === 0) {
    count.held = [];
    return nothingInFlight(loop);
  }
  count.held = heldBack(step.setup, step.ran);
  return count.held.length === 0 ? "wait" : nothingStarted(loop, count.held.join("; and "));
}

function quiet(loop: LoopSetup, said: ReturnType<typeof saidOnce>): LoopSetup {
  if (!loop.service) {
    return loop;
  }
  return {
    ...loop,
    log: said.through(loop.log),
    setup: async () => {
      const made = await loop.setup();
      return made.kind === "ok"
        ? { kind: "ok", value: { ...made.value, service: true, log: said.through(made.value.log) } }
        : made;
    },
  };
}

async function passes(given: LoopSetup): Promise<Result<LoopEnd>> {
  const said = saidOnce();
  const loop = quiet(given, said);
  const count: Count = { passes: 0, failedInRow: 0, failedActions: false, held: [], failed: new Set() };
  for (;;) {
    await clearWake(loop);
    const after = next(loop, count, await passAndLook(loop));
    said.settle();
    if (after === "failed") {
      return { kind: "failed", reason: `${MAX_FAILED_PASSES} passes in a row failed; the orchestrator loop ends` };
    }
    if (after === "end") {
      return { kind: "ok", value: { passes: count.passes, failedActions: count.failedActions, held: count.held } };
    }
    if (after.wait > 0) {
      await loop.sleep(after.wait, after.firm === true);
    }
  }
}

export async function orchestratorLoop(loop: LoopSetup): Promise<Result<LoopEnd>> {
  if (!plainName(loop.project)) {
    return { kind: "failed", reason: `the project must be a plain name, got ${JSON.stringify(loop.project)}` };
  }
  const held = await lock({ home: loop.home, project: loop.project, guard: LOOP_GUARD });
  if (held.kind === "busy") {
    return { kind: "failed", reason: held.reason };
  }
  try {
    await loop.sweep();
    const ended = await passes(loop);
    await endRecord(loop, ended);
    return ended;
  } finally {
    await clearWake(loop);
    await held.release();
  }
}

function endedOf(at: string, ended: Result<LoopEnd>): LoopEnded {
  if (ended.kind === "failed") {
    return { at, kind: "failed", why: ended.reason };
  }
  return ended.value.held.length > 0
    ? { at, kind: "held", why: ended.value.held.join("; and ") }
    : { at, kind: "done", why: "no ticket is in flight" };
}

async function endRecord(loop: LoopSetup, ended: Result<LoopEnd>): Promise<void> {
  const dir = join(loop.home, "runs", loop.project);
  const temp = join(dir, `.${LOOP_END_FILE}.${randomUUID()}`);
  const record = endedOf(new Date(loop.now()).toISOString(), ended);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(temp, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temp, join(dir, LOOP_END_FILE));
  } catch {
    loop.log(`how the loop ended was not written to ${join(dir, LOOP_END_FILE)}`);
  }
}
