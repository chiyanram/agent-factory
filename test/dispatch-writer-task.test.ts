import { describe, expect, it } from "vitest";
import { NO_CAPS } from "../src/core/dispatch/caps.js";
import { EMPTY, summarize, type Event, type Summary, type WriterMode } from "../src/core/dispatch/records.js";
import { redOf } from "../src/core/dispatch/run.js";
import { decide, type TicketState } from "../src/core/dispatch/table.js";
import { QA_WHY } from "../src/core/dispatch/writer-task.js";
import { DEFAULT_LANES, needsQa } from "../src/core/lane.js";
import type { Lane } from "../src/core/lane-order.js";
import type { OpenLine } from "../src/core/poll.js";

const BUILT = "1".repeat(40);
const QA_HEAD = "2".repeat(40);
const APPROVED_AT = "2026-11-07T08:00:00Z";
const NOW = Date.parse("2026-11-07T10:00:00Z");
const ROW = { criterion: "AC-1: renews", command: "npm test -- -t AC-1", result: "1 passed" };

function line(head: string, over: Partial<OpenLine> = {}): OpenLine {
  return {
    kind: "open",
    number: 12,
    branch: "factory/PROJ-1",
    fork: false,
    lastNoteAt: "",
    head,
    draft: true,
    claimed: true,
    pipeline: { kind: "running" },
    needsHuman: false,
    stop: { kind: "none" },
    asks: 0,
    mergeable: "clean",
    ...over,
  };
}

function ended(mode: WriterMode, head: string, outcome: "done" | "asked" = "done"): Summary["lastWriter"] {
  return { kind: "ended", mode, head, outcome, patch: `${mode}-patch`, evidence: [ROW] };
}

function readyAt(head: string, passed = true): Summary["lastReady"] {
  return { kind: "ended", at: "2026-11-07T09:55:00Z", human: false, head, passed, why: "" };
}

function state(lane: Lane, runs: Partial<Summary>, head = BUILT, over: Partial<OpenLine> = {}): TicketState {
  return {
    ticket: "PROJ-1",
    gate: "forge-ci",
    approval: { kind: "approved", at: APPROVED_AT, lane, testFirst: lane === "bug", qa: needsQa(lane) },
    change: { kind: "open", line: line(head, over) },
    runs: { ...EMPTY, lastAt: "2026-11-07T09:56:00Z", ...runs },
    now: NOW,
    quietMinutes: 30,
    ciWaitMinutes: 120,
    waiver: { kind: "none" },
    caps: NO_CAPS,
    design: { kind: "off" },
  };
}

const built: Partial<Summary> = { lastWriter: ended("fix", BUILT), lastReady: readyAt(BUILT) };

describe("the QA run's place in the decision table", () => {
  it("QA runs in the feature and one-way door lanes only; bug keeps test-first, tiny gets none", () => {
    expect(DEFAULT_LANES.filter((l) => l.qa === true).map((l) => l.name)).toEqual(["feature", "one-way door"]);
    expect(needsQa("bug")).toBe(false);
    expect(needsQa("tiny")).toBe(false);
  });

  it("starts QA once the ready check passed at the implementer's head, before CI and review", () => {
    expect(decide(state("feature", built))).toEqual({ kind: "writer", task: { kind: "qa" }, why: QA_WHY });
    expect(decide(state("one-way door", built))).toEqual({ kind: "writer", task: { kind: "qa" }, why: QA_WHY });
  });

  it("starts no QA in a lane without it, before the ready check passed, or after a failed one", () => {
    expect(decide(state("bug", built))).not.toMatchObject({ task: { kind: "qa" } });
    expect(decide(state("feature", { lastWriter: ended("fix", BUILT) }))).toEqual({ kind: "ready", head: BUILT });
    expect(decide(state("feature", { ...built, lastReady: readyAt(BUILT, false) }))).toMatchObject({
      kind: "writer",
      task: { kind: "ready-failed" },
    });
  });

  it("follows a rework or CI run too, but only once: a done QA run is never started again", () => {
    for (const mode of ["rework", "ci", "rebase"] as const) {
      expect(decide(state("feature", { ...built, lastWriter: ended(mode, BUILT) }))).toMatchObject({
        task: { kind: "qa" },
      });
    }
    const qaDone: Summary["qa"] = { kind: "done", from: "0".repeat(40), head: "0".repeat(40) };
    expect(decide(state("feature", { ...built, qa: qaDone }))).not.toMatchObject({ task: { kind: "qa" } });
  });

  it("sends a QA head to the ready check, and a QA test that fails there to the implementer", () => {
    const qa: Summary["qa"] = { kind: "done", from: BUILT, head: QA_HEAD };
    const atQa = { ...built, lastWriter: ended("qa", QA_HEAD), qa };
    expect(decide(state("feature", atQa, QA_HEAD))).toEqual({ kind: "ready", head: QA_HEAD });
    const failed = { ...atQa, lastReady: readyAt(QA_HEAD, false), readyFailures: 1 };
    expect(decide(state("feature", failed, QA_HEAD))).toMatchObject({
      kind: "writer",
      task: { kind: "ready-failed", head: QA_HEAD },
    });
  });

  it("runs QA again, as QA, once a person answered its question; its first run gets no answers", () => {
    const answers = [{ question: 1, choice: "a", text: "renew from the due date" }];
    const asked = { ...built, lastWriter: ended("qa", BUILT, "asked") };
    expect(decide(state("feature", asked, BUILT, { answers }))).toMatchObject({
      kind: "writer",
      task: { kind: "qa", answers },
    });
    expect(decide(state("feature", built, BUILT, { answers }))).toEqual({
      kind: "writer",
      task: { kind: "qa" },
      why: QA_WHY,
    });
  });
});

describe("the records keep the QA run (the head it started at and its own)", () => {
  const t = (minute: number) => `2026-11-07T09:${String(minute).padStart(2, "0")}:00Z`;
  const writer = (minute: number, mode: WriterMode, head: string): Event => ({
    at: t(minute),
    kind: "writer-ended",
    mode,
    head,
    outcome: "done",
    reason: "done",
    patch: `${mode}-patch`,
    evidence: [ROW],
    hung: false,
  });
  const ready = (minute: number, head: string): Event => ({
    at: t(minute),
    kind: "ready-ended",
    reason: "done",
    head,
    passed: true,
    why: "",
  });

  it("reads where QA started from the ready check it followed, and leaves the implementer's patches alone", () => {
    const runs = summarize({
      events: [writer(10, "fix", BUILT), ready(11, BUILT), writer(20, "qa", QA_HEAD)],
      since: APPROVED_AT,
    });
    expect(runs.qa).toEqual({ kind: "done", from: BUILT, head: QA_HEAD });
    expect(runs.implementerPatch).toBe("fix-patch");
    expect(runs.lastWriter).toMatchObject({ mode: "qa", head: QA_HEAD });
  });

  it("gives the ready check at the QA head where QA started, and at no other head", () => {
    const qa: Summary["qa"] = { kind: "done", from: BUILT, head: QA_HEAD };
    const s = state("feature", { qa }, QA_HEAD);
    expect(redOf(s, QA_HEAD)).toEqual({ red: { from: BUILT } });
    expect(redOf(s, "3".repeat(40))).toEqual({});
    expect(redOf(state("feature", {}), BUILT)).toEqual({});
  });
});
