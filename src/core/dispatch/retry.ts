// retry — a run that failed before it could push anything is tried again in place: a read-only run (the ready check,
// the review, the local verifier) that failed or whose pass stopped before it ended, and a writer start whose claim the
// git host refused, so no run began. Its n-th failure in a row at one head waits for the backoff (event.ts backoffMs:
// 10 s, doubling, at most 5 minutes), then the step runs again; the MAX_RUN_FAILURES-th goes to a person. A failure at
// another head does not count, and a run of that step that ends clears them. A writer run that started and never
// ended is never tried again, since it may have pushed (table.ts). Pure.
//
// The record keeps the failures in a row (failedRuns, records.ts): a read-only run's "spent" line ends its start and
// adds one, a "setup-refused" line for the phase of the open start ends that start and adds one, and a read-only start
// the pass lost adds one when the next run starts. Until then the table counts the lost start itself.
//
// **Today:** a review round that fails after posting some of its threads posts them again on its retry (#1010).

import { backoffMs, type Phase } from "./event.js";
import type { Summary } from "./records.js";
import type { Action, TicketState } from "./table.js";

export const MAX_RUN_FAILURES = 3;

export const READ_ONLY: ReadonlySet<Phase> = new Set(["ready", "review", "verify"]);

export type FailedRuns =
  | { readonly kind: "none" }
  | {
      readonly kind: "failed";
      readonly phase: Phase;
      readonly head: string;
      readonly at: readonly string[];
      readonly why: string;
    };

export const NO_FAILED_RUNS: FailedRuns = { kind: "none" };

const LOST = "its pass stopped before it ended";

type Failure = { readonly phase: Phase; readonly head: string; readonly at: string; readonly why: string };

function failedAgain(before: FailedRuns, run: Failure): FailedRuns {
  const same = before.kind === "failed" && before.phase === run.phase && before.head === run.head;
  return {
    kind: "failed",
    phase: run.phase,
    head: run.head,
    at: same ? [...before.at, run.at] : [run.at],
    why: run.why,
  };
}

type Runs = Pick<Summary, "interrupted" | "failedRuns">;

export function endedRun(s: Runs, phase: Phase): FailedRuns {
  return s.failedRuns.kind === "failed" && s.failedRuns.phase === phase ? NO_FAILED_RUNS : s.failedRuns;
}

export function lostRun(s: Runs): FailedRuns {
  const i = s.interrupted;
  return i.kind === "interrupted" && READ_ONLY.has(i.phase)
    ? failedAgain(s.failedRuns, { phase: i.phase, head: i.head ?? "", at: i.at, why: LOST })
    : s.failedRuns;
}

export function spentRun(s: Runs, e: Failure): Partial<Runs> {
  return READ_ONLY.has(e.phase) ? { interrupted: { kind: "none" }, failedRuns: failedAgain(s.failedRuns, e) } : {};
}

export function refusedRun(s: Runs, e: Omit<Failure, "head">): Partial<Runs> {
  const i = s.interrupted;
  return i.kind === "interrupted" && i.phase === e.phase
    ? { interrupted: { kind: "none" }, failedRuns: failedAgain(s.failedRuns, { ...e, head: i.head ?? "" }) }
    : {};
}

type Tries = { readonly at: readonly string[]; readonly why: string };

function kept(f: FailedRuns, phase: Phase, head: string): Tries {
  return f.kind === "failed" && f.phase === phase && f.head === head ? f : { at: [], why: "" };
}

function lostAt(i: Summary["interrupted"], phase: Phase): { readonly at: string; readonly head: string } | undefined {
  return i.kind === "interrupted" && i.phase === phase && READ_ONLY.has(phase)
    ? { at: i.at, head: i.head ?? "" }
    : undefined;
}

function lost(i: Summary["interrupted"], phase: Phase, head: string): readonly string[] {
  const start = lostAt(i, phase);
  return start !== undefined && start.head === head ? [start.at] : [];
}

function triesAt(runs: Runs, phase: Phase, head: string): Tries {
  const before = kept(runs.failedRuns, phase, head);
  const unended = lost(runs.interrupted, phase, head);
  return unended.length === 0 ? before : { at: [...before.at, ...unended], why: LOST };
}

const PHASE_OF: Readonly<Partial<Record<Action["kind"], Phase>>> = {
  writer: "writer",
  ready: "ready",
  review: "review",
  verify: "verify",
};

const NAMES: Readonly<Partial<Record<Phase, string>>> = {
  writer: "writer's start",
  ready: "ready check",
  review: "review run",
  verify: "local verifier",
};

function headFor(state: TicketState, action: Action): string {
  if ("head" in action) {
    return action.head;
  }
  return state.change.kind === "open" ? state.change.line.head : "";
}

type Found = { readonly phase: Phase; readonly tries: Tries; readonly last: string };

function foundAt(state: TicketState, action: Action, phase: Phase): Found | undefined {
  const tries = triesAt(state.runs, phase, headFor(state, action));
  const last = tries.at.at(-1);
  return last === undefined ? undefined : { phase, tries, last };
}

function found(state: TicketState, action: Action): Found | undefined {
  const phase = PHASE_OF[action.kind];
  return phase === undefined ? undefined : foundAt(state, action, phase);
}

function held(state: TicketState, action: Action, f: Found): Action {
  const name = NAMES[f.phase] ?? f.phase;
  const n = f.tries.at.length;
  if (n >= MAX_RUN_FAILURES) {
    return { kind: "needs-human", why: `the ${name} failed ${n} times at this head; the last: ${f.tries.why}` };
  }
  const due = Date.parse(f.last) + backoffMs(n);
  return state.now < due
    ? {
        kind: "wait",
        wait: "retry",
        why: `the ${name} failed (${f.tries.why}); the next try is at ${new Date(due).toISOString()}`,
      }
    : action;
}

export function retried(state: TicketState, action: Action): Action {
  const f = found(state, action);
  return f === undefined ? action : held(state, action, f);
}
