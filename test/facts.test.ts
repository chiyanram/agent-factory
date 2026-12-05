import { describe, expect, it } from "vitest";
import { checkFacts, factProblems, factsLane, isDoc, parseFacts, plannedFacts, type Facts } from "../src/core/facts.js";

const NO = '"no" (the operator, round 1)';
const CODE: ReadonlySet<string> = new Set(["door-path", "docs-only", "modules", "open-questions"]);

function shown(value: boolean | number): string {
  if (typeof value === "number") {
    return String(value);
  }
  return value ? "yes" : "no";
}

function facts(over: Partial<Record<string, boolean | number>> = {}): Facts {
  const base: Record<string, boolean | number> = {
    "door-path": false,
    "docs-only": false,
    modules: 1,
    "stored-data": false,
    "public-contract": false,
    "deploy-step": false,
    "new-behaviour": false,
    defect: false,
    "open-questions": 0,
    ...over,
  };
  const block = Object.entries(base)
    .map(([name, value]) => `- ${name}: ${shown(value)} — ${CODE.has(name) ? "src/a.ts" : NO}`)
    .join("\n");
  const parsed = parseFacts(block);
  if (parsed.kind !== "ok") {
    throw new Error(parsed.problems.join("; "));
  }
  return parsed.facts;
}

const BLOCK = [
  "- door-path: no — no Planned file under lanes.oneWayDoor",
  "- docs-only: no — src/a.ts",
  "- modules: 1 — src",
  '- stored-data: no — "no" (the operator, round 1)',
  '- public-contract: no — "no" (the operator, round 1)',
  '- deploy-step: no — "no" (the operator, round 1)',
  '- new-behaviour: no — "no" (the operator, round 1)',
  '- defect: yes — "the total is wrong" (the operator, round 1)',
  "- open-questions: 2 — grill round 1",
].join("\n");

describe("factsLane: the lane from the facts, first match wins (#945)", () => {
  it.each([
    ["door-path", "one-way door"],
    ["stored-data", "one-way door"],
    ["public-contract", "one-way door"],
    ["deploy-step", "one-way door"],
    ["new-behaviour", "feature"],
    ["defect", "bug"],
    ["docs-only", "tiny"],
  ] as const)("%s: yes gives %s", (fact, lane) => {
    expect(factsLane(facts({ [fact]: true })).lane).toBe(lane);
  });

  it("gives feature to code with no new behaviour and no defect: a refactor gets no test-first run", () => {
    expect(factsLane(facts())).toEqual({
      lane: "feature",
      why: "it changes code with no new behaviour and no defect",
    });
  });

  it("takes the heavier row when two facts hold: a one-way fact over new behaviour, new behaviour over a defect", () => {
    expect(factsLane(facts({ "stored-data": true, "new-behaviour": true })).lane).toBe("one-way door");
    expect(factsLane(facts({ "new-behaviour": true, defect: true })).lane).toBe("feature");
    expect(factsLane(facts({ defect: true, "docs-only": true })).lane).toBe("bug");
    expect(factsLane(facts({ "door-path": true, "docs-only": true })).lane).toBe("one-way door");
  });

  it("names the fact and its evidence in the why", () => {
    expect(factsLane(facts({ "stored-data": true })).why).toBe(
      'data already stored changes ("no" (the operator, round 1))',
    );
  });
});

describe("parseFacts: what the ## Facts block must hold (#945)", () => {
  it("refuses a missing section in one line, and checks the code facts against the Planned files", () => {
    expect(checkFacts("", ["src/a.ts"])).toEqual({
      kind: "invalid",
      problems: [
        "missing a '## Facts' section: the change's facts, each with its evidence, as the template lists them",
      ],
    });
    expect(checkFacts(BLOCK, ["src/a.ts"]).kind).toBe("ok");
    expect(checkFacts(BLOCK, ["src/a.ts", "lib/b.ts"])).toEqual({
      kind: "invalid",
      problems: ["the fact modules says 1, but the Planned files have 2 distinct parent folders"],
    });
  });

  it("refuses an empty block and names each missing fact", () => {
    const parsed = parseFacts("");
    expect(parsed.kind === "invalid" && parsed.problems).toEqual([
      "the '## Facts' section has no line for door-path",
      "the '## Facts' section has no line for docs-only",
      "the '## Facts' section has no line for modules",
      "the '## Facts' section has no line for stored-data",
      "the '## Facts' section has no line for public-contract",
      "the '## Facts' section has no line for deploy-step",
      "the '## Facts' section has no line for new-behaviour",
      "the '## Facts' section has no line for defect",
      "the '## Facts' section has no line for open-questions",
    ]);
  });

  it("refuses a fact with no evidence, a word that is not yes or no, a count that is not a number, an unknown fact and a fact twice", () => {
    const parsed = parseFacts(
      [
        "- door-path: no",
        "- docs-only: maybe — src/a.ts",
        "- modules: some — src/a.ts",
        "- stored-data: no — the coordinator thinks so",
        '- public-contract: no — "no" (the operator, round 1)',
        '- deploy-step: no — "no" (the operator, round 1)',
        '- new-behaviour: no — "no" (the operator, round 1)',
        '- defect: no — "no" (the operator, round 1)',
        '- defect: no — "no" (the operator, round 1)',
        "- open-questions: 2 — grill round 1",
        "- size: big — src/a.ts",
      ].join("\n"),
    );
    expect(parsed.kind === "invalid" && parsed.problems).toEqual([
      "the fact door-path has no evidence: write '- door-path: yes|no — <file:line or \"quote\" (who, round n)>'",
      'the fact docs-only must be yes or no, got "maybe"',
      'the fact modules must be a number, got "some"',
      'the fact stored-data is asked in the grill: its evidence must be the person\'s "quote" (who, round n)',
      "the fact defect appears more than once",
      "the '## Facts' section names an unknown fact \"size\"",
    ]);
  });

  it("takes n/a for a grill fact only when docs-only is yes", () => {
    const na = (docsOnly: string): string =>
      [
        "- door-path: no — no Planned file under lanes.oneWayDoor",
        `- docs-only: ${docsOnly} — README.md`,
        "- modules: 1 — .",
        "- stored-data: no — n/a, only docs planned",
        "- public-contract: no — n/a, only docs planned",
        "- deploy-step: no — n/a, only docs planned",
        "- new-behaviour: no — n/a, only docs planned",
        "- defect: no — n/a, only docs planned",
        "- open-questions: 0 — no grill",
      ].join("\n");
    expect(parseFacts(na("yes")).kind).toBe("ok");
    expect(parseFacts(na("no")).kind).toBe("invalid");
  });
});

describe("plannedFacts and factProblems: the code facts must match the Planned files (#945)", () => {
  it("counts a module as a distinct parent folder", () => {
    expect(plannedFacts(["src/a.ts", "src/b.ts", "src/core/c.ts", "README.md"]).modules).toBe(3);
  });

  it("reads docs-only from docs alone: a config file counts as code", () => {
    expect(plannedFacts(["README.md", "docs/a.md"]).docsOnly).toBe(true);
    expect(plannedFacts(["README.md", "settings.json"]).docsOnly).toBe(false);
  });

  it("refuses a docs-only or modules fact the Planned files contradict", () => {
    expect(factProblems(facts({ "docs-only": true, modules: 1 }), ["src/a.ts"])).toEqual([
      "the fact docs-only says yes, but src/a.ts is planned and is not a doc",
    ]);
    expect(factProblems(facts({ modules: 1 }), ["README.md"])).toEqual([
      "the fact docs-only says no, but every Planned file is a doc",
    ]);
    expect(factProblems(facts({ modules: 2 }), ["src/a.ts"])).toEqual([
      "the fact modules says 2, but the Planned files have 1 distinct parent folder",
    ]);
    expect(factProblems(facts({ modules: 1 }), ["src/a.ts"])).toEqual([]);
  });

  it("knows a doc by its extension or its name", () => {
    expect(["a.md", "docs/b.rst", "LICENSE", "x/README"].every(isDoc)).toBe(true);
    expect(["a.ts", "b.json", "c.yml"].some(isDoc)).toBe(false);
  });
});
