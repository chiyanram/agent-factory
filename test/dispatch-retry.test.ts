import { describe, expect, it } from "vitest";
import { summarize, type Event } from "../src/core/dispatch/records.js";
import type { Phase } from "../src/core/dispatch/event.js";
import { NO_CAPS } from "../src/core/dispatch/caps.js";
import { decide, inFlight, type TicketState } from "../src/core/dispatch/table.js";
import type { OpenLine } from "../src/core/poll.js";

const H = "1".repeat(40);
const OLD = "2".repeat(40);
const APPROVED_AT = "2026-11-07T08:00:00Z";
const t = (minute: number): string => new Date(Date.parse(APPROVED_AT) + minute * 60_000).toISOString();
const after = (minute: number, ms: number): number => Date.parse(t(minute)) + ms;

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

function state(events: readonly Event[], now: number, gate: TicketState["gate"] = "forge-ci"): TicketState {
  return {
    ticket: "PROJ-1",
    gate,
    approval: { kind: "approved", at: APPROVED_AT, lane: "feature", testFirst: false, qa: false },
    change: { kind: "open", line: line() },
    runs: summarize({ events, since: APPROVED_AT }),
    now,
    quietMinutes: 30,
    ciWaitMinutes: 120,
    waiver: { kind: "none" },
    caps: NO_CAPS,
    design: { kind: "off" },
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
const reviewPassed: Event = { at: t(12), kind: "review-ended", head: H, actOn: 0, reason: "done" };

type ReadOnly = "ready" | "review" | "verify";

const BEFORE: Readonly<Record<ReadOnly, readonly Event[]>> = {
  ready: [wrote],
  review: [wrote, readyPassed],
  verify: [wrote, readyPassed, reviewPassed],
};
const GATE: Readonly<Record<ReadOnly, TicketState["gate"]>> = {
  ready: "forge-ci",
  review: "forge-ci",
  verify: "local",
};

const started = (phase: Phase, minute: number, head = H): Event => ({
  at: t(minute),
  kind: "started",
  phase,
  mode: "none",
  head,
});
const failed = (phase: Phase, minute: number, head = H): Event => ({
  at: t(minute),
  kind: "spent",
  phase,
  head,
  reason: "launch_failed",
});
const tries = (phase: Phase, n: number, head = H, from = 20): readonly Event[] =>
  Array.from({ length: n }, (_, i) => [
    started(phase, from + 2 * i, head),
    failed(phase, from + 1 + 2 * i, head),
  ]).flat();

describe("a failed read-only run is tried again with backoff, then a person decides", () => {
  for (const phase of ["ready", "review", "verify"] as const) {
    it(`a ${phase} run that fails waits for its backoff, then runs again, never handed to a person`, () => {
      const events = [...BEFORE[phase], ...tries(phase, 1)];
      const early = state(events, after(21, 5_000), GATE[phase]);
      expect(decide(early)).toMatchObject({
        kind: "wait",
        wait: "retry",
        why: expect.stringContaining(`the next try is at ${new Date(after(21, 10_000)).toISOString()}`),
      });
      expect(inFlight(early)).toBe(true);
      expect(decide(state(events, after(21, 10_000), GATE[phase]))).toEqual({ kind: phase, head: H });
    });

    it(`the third failed ${phase} run at one head goes to a person, with the last run's reason`, () => {
      const events = [...BEFORE[phase], ...tries(phase, 3)];
      expect(decide(state(events, after(25, 600_000), GATE[phase]))).toMatchObject({
        kind: "needs-human",
        why: expect.stringMatching(/failed 3 times at this head.*launch_failed/),
      });
    });
  }

  it("the backoff doubles with each failure at the head", () => {
    const events = [...BEFORE.review, ...tries("review", 2)];
    expect(decide(state(events, after(23, 15_000)))).toMatchObject({ kind: "wait", wait: "retry" });
    expect(decide(state(events, after(23, 20_000)))).toEqual({ kind: "review", head: H });
  });

  it("a review whose start has no end (the pass died) is a failed try, tried again after its backoff", () => {
    const events = [...BEFORE.review, started("review", 20)];
    expect(decide(state(events, after(20, 5_000)))).toMatchObject({ kind: "wait", wait: "retry" });
    expect(decide(state(events, after(20, 10_000)))).toEqual({ kind: "review", head: H });
  });

  it("a start the pass lost, then a run that failed, count as two tries", () => {
    const events = [...BEFORE.review, started("review", 20), ...tries("review", 1, H, 22)];
    expect(decide(state(events, after(23, 15_000)))).toMatchObject({ kind: "wait", wait: "retry" });
    expect(decide(state(events, after(23, 20_000)))).toEqual({ kind: "review", head: H });
  });

  it("failures at an earlier head do not count at the change's head", () => {
    const events = [...BEFORE.review, ...tries("review", 3, OLD)];
    expect(decide(state(events, after(25, 1_000)))).toEqual({ kind: "review", head: H });
  });

  it("a run that ends clears its step's failures", () => {
    const events = [wrote, ...tries("ready", 2), { ...readyPassed, at: t(24) }];
    expect(summarize({ events, since: APPROVED_AT }).failedRuns).toEqual({ kind: "none" });
  });

  it("a writer run that failed still goes to a person: it may have pushed", () => {
    const events = [...BEFORE.review, started("writer", 20), failed("writer", 21)];
    expect(decide(state(events, after(21, 600_000)))).toMatchObject({
      kind: "needs-human",
      why: expect.stringContaining("never ended"),
    });
  });
});
