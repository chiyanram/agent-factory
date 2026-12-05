// park — a run the provider refused at its usage limit waits for the reset, then runs again, fresh. Pure.
//
// The writer's park is a table rule (table.ts parked), since it names the task to run again. A review round's or a
// design run's park holds the run of that step: before the reset the ticket waits, in flight, in the factory lane;
// after it the same step runs again. The ready check and the local verifier run no model, so they never park. Either
// way an unknown reset, or a refusal again at a reset no later than the one before, goes to a person.
//
// A park is no failure: its line ends the run's start (records.ts) and counts toward neither the failed tries
// (retry.ts) nor the design review's failures (design.ts).

import type { DesignStep, Phase } from "./event.js";
import type { Summary } from "./records.js";
import type { Action, TicketState } from "./table.js";

export const PARK_WAIT = "the provider's usage limit lasts until";

export const DESIGN_PHASE = { review: "design-review", verify: "design-verify" } as const satisfies Readonly<
  Record<DesignStep, Phase>
>;

export type ParkedRun = Extract<Summary["parked"], { kind: "parked" }>;

export function parkHandedOver(p: ParkedRun): Action | undefined {
  if (p.until === "unknown") {
    return { kind: "needs-human", why: `the provider's usage limit; its reset time is unknown: ${p.said}` };
  }
  return p.repeated
    ? { kind: "needs-human", why: `the provider refused again after its usage limit reset at ${p.until}: ${p.said}` }
    : undefined;
}

function stepOf(action: Action): Phase | undefined {
  if (action.kind === "review") {
    return "review";
  }
  return action.kind === "design" ? DESIGN_PHASE[action.step] : undefined;
}

function parkOf(state: TicketState, action: Action): ParkedRun | undefined {
  const p = state.runs.parked;
  return p.kind === "parked" && p.phase === stepOf(action) ? p : undefined;
}

function beforeReset(state: TicketState, p: ParkedRun): Action | undefined {
  return state.now < Date.parse(p.until)
    ? { kind: "wait", wait: "usage-limit", why: `${PARK_WAIT} ${p.until}` }
    : undefined;
}

export function parkHeld(state: TicketState, action: Action): Action {
  const p = parkOf(state, action);
  return p === undefined ? action : (parkHandedOver(p) ?? beforeReset(state, p) ?? action);
}
