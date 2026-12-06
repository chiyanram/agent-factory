import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { keptPath, type At } from "../src/core/kept.js";
import {
  keepPosted,
  keepVerdict,
  postedIds,
  POSTED_FILE,
  readVerdict,
  VERDICT_FILE,
  type Verdict,
} from "../src/core/review/resume.js";
import { tempDir } from "./temp.js";

let at: At;
beforeEach(() => {
  at = { recordsDir: tempDir("factory-resume-"), change: 12, head: "a".repeat(40) };
});
afterEach(() => rmSync(at.recordsDir, { recursive: true, force: true }));

const VERDICT: Verdict = {
  sorted: [
    {
      id: "F1",
      file: "svc/Main.java",
      line: 3,
      lineEnd: 5,
      rule: "ERR1",
      severity: "blocker",
      grade: "walked",
      finding: "returns 2",
      fix: "return the sum",
      quote: "return 2;",
      source: "review",
      lens: "errors",
      lenses: ["errors", "smells"],
      axis: "standards",
      kind: "rule",
      category: "bug",
      evidence: "add(1, 1) is 2",
      bucket: "act_on",
      why: "real",
    },
  ],
  spent: { costUsd: 0.3, find: 10, verify: 20 },
  lenses: { errors: 1, smells: 0 },
  citesNotFound: 0,
};

function plant(file: string, text: string): void {
  mkdirSync(join(at.recordsDir, "12", at.head), { recursive: true });
  writeFileSync(keptPath(at, file), text);
}

describe("resume", () => {
  it("reads back the verdict it kept, field for field", async () => {
    expect(await keepVerdict(at, VERDICT)).toMatchObject({ kind: "ok" });
    expect(await readVerdict(at)).toEqual(VERDICT);
  });

  it("reads no verdict when none was kept, the file is not JSON, or a finding lacks a field", async () => {
    expect(await readVerdict(at)).toBe("none");
    plant(VERDICT_FILE, "{not json");
    expect(await readVerdict(at)).toBe("none");
    plant(VERDICT_FILE, JSON.stringify({ ...VERDICT, sorted: [{ ...VERDICT.sorted[0], bucket: "maybe" }] }));
    expect(await readVerdict(at)).toBe("none");
  });

  it("keeps each posted thread's finding id, and reads none from a missing or broken file", async () => {
    expect([...(await postedIds(at))]).toEqual([]);
    await keepPosted(at, new Set(["F1", "F3"]));
    expect([...(await postedIds(at))]).toEqual(["F1", "F3"]);
    plant(POSTED_FILE, '{"F1": true}');
    expect([...(await postedIds(at))]).toEqual([]);
  });
});
