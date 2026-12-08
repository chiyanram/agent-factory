import { describe, expect, it } from "vitest";
import { summarize, type Event } from "../src/core/dispatch/records.js";
import type { Phase } from "../src/core/dispatch/event.js";
import { NO_CAPS } from "../src/core/dispatch/caps.js";
import { decide, inFlight, type TicketState } from "../src/core/dispatch/table.js";
import type { OpenLine } from "../src/core/poll.js";

const H = "1".repeat(40);
const S = "a".repeat(64);
const APPROVED_AT = "2026-11-07T08:00:00Z";
const UNTIL = "2026-11-07T14:00:00Z";
const SAID = "You've hit your limit · resets 2pm (UTC)";
const t = (minute: number): string => new Date(Date.parse(APPROVED_AT) + minute * 60_000).toISOString();

function line(): OpenLine {
  return {
    kind: "open",
    number: 12,
    branch: "factory/PROJ-1",
    fork: false,
    lastNoteAt: "",
    head: H,
    draft: true,
    claimed: true,
    pipeline: { kind: "success" },
    needsHuman: false,
    stop: { kind: "none" },
    asks: 0,
    mergeable: "clean",
  };
}

function state(events: readonly Event[], now: string, design: TicketState["design"] = { kind: "off" }): TicketState {
  return {
    ticket: "PROJ-1",
    gate: "forge-ci",
    approval: { kind: "approved", at: APPROVED_AT, lane: "feature", testFirst: false, qa: false },
    change: { kind: "open", line: line() },
    runs: summarize({ events, since: APPROVED_AT }),
    now: Date.parse(now),
    quietMinutes: 30,
    ciWaitMinutes: 120,
    waiver: { kind: "none" },
    caps: NO_CAPS,
    design,
  };
}

const wrote: Event = {
  at: t(10),
  kind: "writer-ended",
  mode: "fix",
  head: H,
  patch: "p1",
  evidence: [],
  hung: false,
  outcome: "done",
  reason: "done",
};
const readyPassed: Event = { at: t(11), kind: "ready-ended", head: H, passed: true, why: "", reason: "done" };

const started = (phase: Phase, minute: number, head = H): Event => ({
  at: t(minute),
  kind: "started",
  phase,
  mode: "none",
  head,
});
const parked = (phase: Phase, minute: number, until = UNTIL, head = H): Event => ({
  at: t(minute),
  kind: "parked",
  phase,
  head,
  until,
  said: SAID,
  spend: { usd: 0.2, tokens: 10 },
  reason: "usage_limit",
});

const REVIEW = [wrote, readyPassed, started("review", 20), parked("review", 21)];

describe("a review round or design run at the provider's usage limit parks, with no failure counted (#708)", () => {
  it("a parked review round waits in flight until the reset, then the review runs again", () => {
    const before = state(REVIEW, "2026-11-07T13:59:00Z");
    expect(decide(before)).toEqual({
      kind: "wait",
      wait: "usage-limit",
      why: `the provider's usage limit lasts until ${UNTIL}`,
    });
    expect(inFlight(before)).toBe(true);
    expect(decide(state(REVIEW, UNTIL))).toEqual({ kind: "review", head: H });
  });

  it("a park is no failed try: three parks at later resets never reach the retry cap, and count their spend", () => {
    const resets = ["2026-11-07T14:00:00Z", "2026-11-07T15:00:00Z", "2026-11-07T16:00:00Z"];
    const events = [
      wrote,
      readyPassed,
      ...resets.flatMap((until, i) => [started("review", 20 + 2 * i), parked("review", 21 + 2 * i, until)]),
    ];
    const runs = summarize({ events, since: APPROVED_AT });
    expect(runs.failedRuns).toEqual({ kind: "none" });
    expect(runs.spent).toMatchObject({ usd: expect.closeTo(0.6, 9), tokens: 30 });
    expect(decide(state(events, "2026-11-07T16:00:00Z"))).toEqual({ kind: "review", head: H });
  });

  it("a person's needs-human or /stop still comes first while a review round is parked", () => {
    const during = state(REVIEW, "2026-11-07T13:00:00Z");
    const labelled = { ...during, change: { kind: "open", line: { ...line(), needsHuman: true } } } as const;
    expect(decide(labelled)).toMatchObject({ wait: "needs-human" });
    const stopped = {
      ...during,
      change: { kind: "open", line: { ...line(), stop: { kind: "stopped", at: t(30) } } },
    } as const;
    expect(decide(stopped)).toMatchObject({ wait: "stopped" });
  });

  it("an unknown reset goes to a person with the CLI's words", () => {
    const unknown = [wrote, readyPassed, started("review", 20), parked("review", 21, "unknown")];
    expect(decide(state(unknown, "2026-11-07T09:00:00Z"))).toEqual({
      kind: "needs-human",
      why: `the provider's usage limit; its reset time is unknown: ${SAID}`,
    });
  });

  it("a refusal again at a reset no later than the one before goes to a person", () => {
    const again = [...REVIEW, started("review", 400), parked("review", 401)];
    expect(decide(state(again, "2026-11-07T14:45:00Z"))).toEqual({
      kind: "needs-human",
      why: `the provider refused again after its usage limit reset at ${UNTIL}: ${SAID}`,
    });
  });

  it("a parked design run waits until the reset, then the same design step runs again", () => {
    const events = [started("design-review", 5, ""), parked("design-review", 6, UNTIL, "")];
    const design = { kind: "run", step: "review", spec: S } as const;
    const before = state(events, "2026-11-07T13:00:00Z", design);
    expect(decide(before)).toEqual({
      kind: "wait",
      wait: "usage-limit",
      why: `the provider's usage limit lasts until ${UNTIL}`,
    });
    expect(inFlight(before)).toBe(true);
    expect(decide(state(events, UNTIL, design))).toEqual({ kind: "design", step: "review", spec: S });
  });
});
