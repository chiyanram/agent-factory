// timeline (#488 AC-1): a merge's timeline line, read from the ticket's run records with no model, and written and read
// back as a record line.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readRecords, record, type Event } from "../src/core/dispatch/records.js";
import { timelineOf, UNRECORDED } from "../src/core/dispatch/timeline.js";
import { tempDir } from "./temp.js";

const H = "1".repeat(40);
const row = (rule: string | undefined, acted: boolean) => ({
  id: "F1",
  lens: "rule" as const,
  category: "bug" as const,
  bucket: "act_on" as const,
  file: "a.ts",
  line: 3,
  acted,
  ...(rule === undefined ? {} : { rule }),
});

const EVENTS: readonly Event[] = [
  { at: "2026-11-13T08:00:00Z", kind: "begun", by: "ram", via: "terminal" },
  {
    at: "2026-11-13T09:00:00Z",
    kind: "writer-ended",
    mode: "fix",
    head: H,
    outcome: "done",
    reason: "done",
    patch: "p",
    evidence: [],
    hung: false,
    spend: { usd: 1.5, tokens: 1000 },
  },
  {
    at: "2026-11-13T09:30:00Z",
    kind: "review-ended",
    reason: "done",
    head: H,
    actOn: 2,
    spend: { usd: 0.4, tokens: 300 },
    found: { CR1: { act_on: 2, noted: 1 }, logic: { consider: 1 } },
  },
  {
    at: "2026-11-13T10:00:00Z",
    kind: "writer-ended",
    mode: "rework",
    head: H,
    outcome: "done",
    reason: "done",
    patch: "p",
    evidence: [],
    hung: false,
  },
  { at: "2026-11-13T10:05:00Z", kind: "review-ended", reason: "done", head: H, actOn: 0, spend: { usd: 0, tokens: 0 } },
  { at: "2026-11-13T10:10:00Z", kind: "blocked", why: "the writer asked for a person" },
  { at: "2026-11-13T10:20:00Z", kind: "blocked", why: "the claim went quiet" },
  { at: "2026-11-13T11:10:00Z", kind: "begun", by: "mo", via: "terminal" },
  {
    at: "2026-11-13T11:30:00Z",
    kind: "review-ended",
    reason: "done",
    head: H,
    actOn: 0,
    spend: { usd: 0.6, tokens: 500 },
    found: { CR1: { dismissed: 1 } },
    acted: { since: H, rows: [row("CR1", true), row("CR1", false), row("logic", true), row(undefined, false)] },
  },
  {
    at: "2026-11-13T11:40:00Z",
    kind: "spent",
    reason: "unknown",
    phase: "review",
    head: H,
    spend: { usd: 0.1, tokens: 50 },
  },
  { at: "2026-11-13T11:50:00Z", kind: "blocked", why: "the ready check failed twice" },
  { at: "2026-11-13T12:00:00Z", kind: "merged", number: 9, sha: "a".repeat(40), by: "mo" },
];

describe("a merge's timeline (#488 AC-1)", () => {
  const line = timelineOf(EVENTS, { number: 9, at: "2026-11-13T12:00:00Z" });

  it("counts the review rounds, and every round's findings per rule ID and bucket", () => {
    expect(line).toMatchObject({ at: "2026-11-13T12:00:00Z", kind: "timeline", number: 9, rounds: 2 });
    expect(line.found).toEqual({ CR1: { act_on: 2, noted: 1, dismissed: 1 }, logic: { consider: 1 } });
  });

  it("counts acted-on per rule ID; a row kept before rows carried their rule is unrecorded", () => {
    expect(line.acted).toEqual({
      CR1: { acted: 1, of: 2 },
      logic: { acted: 1, of: 1 },
      [UNRECORDED]: { acted: 0, of: 1 },
    });
  });

  it("adds up what each run kind spent, and counts a run that was not measured", () => {
    expect(line.spend).toEqual({
      implementer: { usd: 1.5, tokens: 1000 },
      "automated review": { usd: 1.1, tokens: 850 },
    });
    expect(line.unmeasured).toBe(1);
  });

  it("is the same line for records that also hold reasons, a refused setup and an unmeasured failed run", () => {
    const merged = { number: 9, at: "2026-11-13T12:00:00Z" };
    const withNew: readonly Event[] = [
      ...EVENTS.slice(0, -1).map((e) =>
        e.kind === "writer-ended" || e.kind === "review-ended" ? Object.assign({}, e, { reason: "done" as const }) : e,
      ),
      { at: "2026-11-13T11:45:00Z", kind: "setup-refused", phase: "verify", why: "the local verifier is not set up" },
      { at: "2026-11-13T11:46:00Z", kind: "spent", phase: "verify", head: H, reason: "unknown" },
      ...EVENTS.slice(-1),
    ];
    expect(timelineOf(withNew, merged)).toEqual(timelineOf(EVENTS, merged));
  });

  it("names each rescue: the hand-over a person took back, its wait and why", () => {
    expect(line.rescues).toEqual([
      { at: "2026-11-13T11:10:00Z", waitedMs: 3_600_000, why: "the writer asked for a person", by: "mo" },
    ]);
  });

  it("is empty for a ticket that merged with no run", () => {
    expect(timelineOf([], { number: 3, at: "2026-11-13T12:00:00Z" })).toEqual({
      at: "2026-11-13T12:00:00Z",
      kind: "timeline",
      number: 3,
      rounds: 0,
      found: {},
      acted: {},
      spend: {},
      unmeasured: 0,
      rescues: [],
    });
  });
});

describe("a timeline line in the run records (#488)", () => {
  let home = "";
  beforeEach(() => {
    home = tempDir("timeline-");
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });
  const where = () => ({ home, project: "ledger", ticket: "PROJ-9" });

  it("is written and read back as it was", async () => {
    const line = timelineOf(EVENTS, { number: 9, at: "2026-11-13T12:00:00Z" });
    expect((await record({ where: where(), event: line })).kind).toBe("ok");
    const read = await readRecords(where());
    expect(read.kind === "ok" ? read.value : read).toEqual([line]);
  });

  it("refuses a review-ended line whose found is a list, not counts per rule ID", async () => {
    mkdirSync(join(home, "runs", "ledger"), { recursive: true });
    const line = { at: "2026-11-13T09:30:00Z", kind: "review-ended", head: H, actOn: 0, found: [{ act_on: 1 }] };
    appendFileSync(join(home, "runs", "ledger", "PROJ-9.jsonl"), `${JSON.stringify(line)}\n`);
    expect((await readRecords(where())).kind).toBe("failed");
  });

  it.each([
    ["a count that is not whole", { rounds: 1.5 }],
    ["acted above of", { acted: { CR1: { acted: 3, of: 2 } } }],
    ["a bucket that is not one", { found: { CR1: { later: 1 } } }],
    ["a rescue with no why", { rescues: [{ at: "2026-11-13T11:10:00Z", waitedMs: 0 }] }],
    ["a rescue whose wait is not a count", { rescues: [{ at: "2026-11-13T11:10:00Z", waitedMs: "1h", why: "w" }] }],
    ["a spend that is not one", { spend: { implementer: { usd: -1, tokens: 0 } } }],
    ["no found at all", { found: undefined }],
    ["found as a list", { found: [] }],
    ["a spend under a key that is not a run kind", { spend: { bogus: { usd: 1, tokens: 1 } } }],
  ])("refuses a line with %s", async (_why, over) => {
    const line = { ...timelineOf([], { number: 9, at: "2026-11-13T12:00:00Z" }), ...over };
    mkdirSync(join(home, "runs", "ledger"), { recursive: true });
    appendFileSync(join(home, "runs", "ledger", "PROJ-9.jsonl"), `${JSON.stringify(line)}\n`);
    expect((await readRecords(where())).kind).toBe("failed");
  });
});

describe("a merge's timeline counts infra reds apart (#873)", () => {
  it("counts each gate re-run the factory made for an infrastructure red, and writes the count back as it was", async () => {
    const rerun = (at: string) => ({ at, kind: "gate-rerun", head: H, why: "runner lost" }) as const;
    const merged = { number: 9, at: "2026-11-13T12:00:00Z" };
    const line = timelineOf([...EVENTS, rerun("2026-11-13T11:50:00Z"), rerun("2026-11-13T11:55:00Z")], merged);
    expect(line.infraReruns).toBe(2);
    expect(line.rounds).toBe(timelineOf(EVENTS, merged).rounds);
    expect(timelineOf(EVENTS, merged)).not.toHaveProperty("infraReruns");
  });
});

describe("a timeline line with infra re-runs in the run records (#873)", () => {
  let home = "";
  beforeEach(() => {
    home = tempDir("timeline-infra-");
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("is written and read back as it was", async () => {
    const where = { home, project: "ledger", ticket: "PROJ-9" };
    const line = { ...timelineOf(EVENTS, { number: 9, at: "2026-11-13T12:00:00Z" }), infraReruns: 1 };
    expect((await record({ where, event: line })).kind).toBe("ok");
    const read = await readRecords(where);
    expect(read.kind === "ok" ? read.value : read).toEqual([line]);
  });
});
