import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Box, Ran } from "../src/core/box/types.js";
import type { ReadyFacts, RunInput } from "../src/core/dispatch/steps.js";
import type { Forge } from "../src/core/forge/types.js";
import type { ProjectFile } from "../src/core/project.js";
import type { Evidence } from "../src/core/report.js";
import { addedTestLines, unnamed } from "../src/core/ready/ac-named.js";
import { TEST_FILES } from "../src/core/ready/floor.js";
import { greenWhy, passedAtBase } from "../src/core/ready/red.js";
import { readyStep, type BoxPlan } from "../src/core/ready/steps.js";
import type { Row } from "../src/core/ready/boxrun.js";
import { fakeBox, type FakeBox } from "./fake-box.js";
import { project, type Project } from "./review-repo.js";

let p: Project;
let built = "";
let qaHead = "";

beforeEach(() => {
  p = project("factory/PROJ-12");
  p.git("push", "-q", "origin", "main");
  p.git("checkout", "-q", "factory/PROJ-12");
  p.git("merge", "-q", "--no-edit", "main");
  p.write("svc/Renewal.java", "class Renewal { int days() { return 14; } }\n");
  built = p.commitAll("the implementer's change");
  p.write("test/RenewalTest.java", "class RenewalTest {\n  @Test void ac1RenewsForFourteenDays() {}\n}\n");
  qaHead = p.commitAll("test: acceptance tests for PROJ-12");
  p.git("push", "-q", "origin", "factory/PROJ-12");
  p.git("checkout", "-q", "main");
});
afterEach(() => rmSync(p.root, { recursive: true, force: true }));

const exited = (code: number): Ran => ({ kind: "exited", code, stdout: "", stderr: "" });
const row = (criterion: string): Evidence => ({ criterion, command: "make test", result: "ok" });

const PROJECT: ProjectFile = {
  gate: { kind: "local", verify: ["make", "verify"] },
  ready: { programs: ["make"], timeoutSeconds: 60, testFiles: TEST_FILES, judgeFiles: [] },
  egress: { allow: [] },
};

const notUsed = async () => ({ kind: "failed" as const, reason: "not used" });
const forge: Forge = {
  name: "github",
  mark: "#",
  me: notUsed,
  change: notUsed,
  landed: notUsed,
  defaultBranch: async () => ({ kind: "ok", value: "main" }),
  branchExists: notUsed,
  branchState: notUsed,
  issueState: notUsed,
  issueBody: notUsed,
  setIssueBody: notUsed,
  openChange: notUsed,
  addLabel: notUsed,
  removeLabel: notUsed,
  note: async () => ({ kind: "ok" }),
  setBody: notUsed,
  notes: notUsed,
  lineFinding: notUsed,
  ciConfig: notUsed,
  waiting: notUsed,
  claimed: notUsed,
  changes: notUsed,
  failedJobs: notUsed,
  retryJobs: notUsed,
  status: notUsed,
};

function trees(fake: FakeBox, seen: string[][]): Box {
  return {
    ...fake.box,
    run: async (call) => {
      const start = fake.calls.findLast((c) => c.op === "start");
      const root = start?.op === "start" ? start.spec.worktree : "";
      seen.push(readdirSync(root, { recursive: true, encoding: "utf8" }).toSorted());
      return fake.box.run(call);
    },
  };
}

function plan(box: Box): BoxPlan {
  return {
    kind: "ready",
    project: PROJECT,
    records: join(p.root, "home", "kept", "ledger"),
    setup: {
      box,
      image: { kind: "pinned", ref: `factory/box@sha256:${"0".repeat(64)}` },
      egress: async () => ({ kind: "own" }),
      repo: p.clone,
      env: p.env,
      runsDir: join(p.root, "box-runs"),
      project: "ledger",
    },
  };
}

type Input = RunInput & { readonly evidence: readonly Evidence[]; readonly red?: { readonly from: string } };

function input(evidence: readonly Evidence[], criteria: readonly string[], red = true): Input & ReadyFacts {
  return {
    ticket: "PROJ-12",
    head: qaHead,
    evidence,
    criteria,
    oneWayDoor: [],
    ...(red ? { red: { from: built } } : {}),
    change: {
      kind: "open",
      line: {
        kind: "open",
        number: 12,
        branch: "factory/PROJ-12",
        fork: false,
        lastNoteAt: "",
        head: qaHead,
        draft: false,
        claimed: true,
        pipeline: { kind: "none" },
        needsHuman: false,
        stop: { kind: "none" },
        asks: 0,
        mergeable: "clean",
      },
    },
  };
}

async function check(box: Box, given: Input & ReadyFacts, waived = "none") {
  const step = readyStep(plan(box), forge, async () => ({ kind: "ok", value: waived }));
  if (step.kind !== "available") throw new Error("unavailable");
  return step.run(given);
}

describe("a QA head's ready check: its tests fail at the base before they count", () => {
  it("runs the rows first at the base with only the QA tests laid over it, then at the head", async () => {
    const fake = fakeBox({ runs: [exited(1), exited(0)] });
    const seen: string[][] = [];
    const out = await check(trees(fake, seen), input([row("AC-1: renews")], ["a renewal lasts 14 days"]));
    expect(out).toMatchObject({ kind: "ok", value: { passed: true, human: false } });
    expect(fake.calls.filter((c) => c.op === "start")).toHaveLength(2);
    expect(seen[0]).toContain(join("test", "RenewalTest.java"));
    expect(seen[0]).not.toContain(join("svc", "Renewal.java"));
    expect(seen[1]).toContain(join("svc", "Renewal.java"));
  });

  it("refuses a QA test that passes at the base: it stops for a person and runs nothing at the head", async () => {
    const fake = fakeBox({ runs: [exited(0)] });
    const out = await check(fake.box, input([row("AC-1: renews")], ["a renewal lasts 14 days"]));
    expect(out).toMatchObject({
      kind: "ok",
      value: {
        passed: false,
        human: true,
        why: expect.stringContaining("row 1 (AC-1: renews): make test passed at the base"),
      },
    });
    expect(fake.calls.filter((c) => c.op === "start")).toHaveLength(1);
  });

  it("runs every row at the base, past one that fails, and names only the rows that passed", async () => {
    const fake = fakeBox({ runs: [exited(1), exited(0)] });
    const rows = [row("AC-1: renews"), { ...row("AC-1: keeps the fee"), command: "make fee" }];
    const out = await check(fake.box, input(rows, ["a renewal lasts 14 days"]));
    expect(fake.calls.filter((c) => c.op === "run")).toHaveLength(2);
    expect(out).toMatchObject({
      kind: "ok",
      value: { human: true, why: expect.stringMatching(/^row 2 \(AC-1: keeps the fee\): make fee passed/) },
    });
  });

  it("stops before any box when no test the QA run added names an acceptance criterion", async () => {
    const fake = fakeBox({ runs: [] });
    const rows = [row("AC-1: renews"), { ...row("AC-2: fee"), command: "make fee" }];
    const out = await check(fake.box, input(rows, ["renews", "keeps the fee"]));
    expect(out).toMatchObject({
      kind: "ok",
      value: { passed: false, human: true, why: expect.stringContaining("no test the QA run added names AC-2") },
    });
    expect(fake.calls).toEqual([]);
  });

  it("lets a person's waiver at this head take both checks off, and checks no other head this way", async () => {
    const waived = fakeBox({ runs: [exited(0)] });
    const out = await check(waived.box, input([row("AC-1: renews")], ["renews"]), qaHead);
    expect(out).toMatchObject({ kind: "ok", value: { passed: true } });
    expect(waived.calls.filter((c) => c.op === "start")).toHaveLength(1);
    const plain = fakeBox({ runs: [exited(0)] });
    expect(await check(plain.box, input([row("AC-1: renews")], ["renews"], false))).toMatchObject({
      kind: "ok",
      value: { passed: true },
    });
    expect(plain.calls.filter((c) => c.op === "start")).toHaveLength(1);
  });
});

describe("ac-named: a test names its criterion", () => {
  const diff = (file: string, ...lines: readonly string[]) =>
    [`diff --git a/${file} b/${file}`, "--- /dev/null", `+++ b/${file}`, "@@ -0,0 +1 @@", ...lines].join("\n");

  it("reads only the lines a change adds to the project's test files", () => {
    const text = [
      diff("test/A.test.ts", "+it('AC-1: renews')", "-it('AC-2: old')", " it('AC-3: kept')"),
      diff("src/a.ts", "+// AC-4"),
      diff("test/B.test.ts", "+++ AC-5 in a line that starts with two pluses"),
    ].join("\n");
    expect(addedTestLines(text, TEST_FILES)).toEqual([
      "it('AC-1: renews')",
      "++ AC-5 in a line that starts with two pluses",
    ]);
  });

  it("counts AC-2, ac_2 and Ac2, never AC-21 or BAC-2", () => {
    const criteria = ["one", "two"];
    expect(unnamed(criteria, ["it('AC-1')", "def test_ac_2_fee():"])).toEqual([]);
    expect(unnamed(criteria, ["void ac1Renews()", "void Ac2Fee()"])).toEqual([]);
    expect(unnamed(criteria, ["it('AC-1')", "it('AC-21')", "BAC-2"])).toEqual(["AC-2"]);
    expect(unnamed(criteria, [])).toEqual(["AC-1", "AC-2"]);
  });
});

describe("red: which rows passed at the base", () => {
  it("names a row that exited 0, and none that failed or ran out of time", () => {
    const at = (ran: Row["ran"]): Row => ({ argv: ["make", "test"], ran });
    const code = (n: number): Row["ran"] => ({ kind: "exited", code: n, stdout: "", stderr: "" });
    const rows = [at(code(0)), at(code(2)), at({ kind: "timedOut", seconds: 60 }), at(code(0))];
    expect(passedAtBase(rows)).toEqual([0, 3]);
    const why = greenWhy([row("AC-1: a"), row("AC-2: b")], [1], "a".repeat(40));
    expect(why).toMatch(/^row 2 \(AC-2: b\): make test passed at the base aaaaaaaa/);
    expect(why).toContain("agent-factory waive");
  });
});
