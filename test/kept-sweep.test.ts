import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { keepText, readKept, recordsDirOf } from "../src/core/kept.js";
import { KEPT_DAYS, markMerged, moveFormerRecords, pruneKept } from "../src/core/kept-sweep.js";
import { tempDir } from "./temp.js";

const HEAD = "a".repeat(40);
const DAY = 24 * 60 * 60_000;

let root = "";
let home = "";
let clone = "";
beforeEach(() => {
  root = tempDir("factory-kept-");
  home = join(root, "home");
  clone = join(root, "clone");
  mkdirSync(join(clone, ".git"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const records = () => recordsDirOf(home, "ledger");

describe("kept records live per project under the factory's home, outside the clone", () => {
  it("keeps a record at <home>/kept/<project>/<change>/<head>/, and a fresh clone does not lose it", async () => {
    const at = { recordsDir: records(), change: 12, head: HEAD };
    const kept = await keepText(at, "ready.txt", "row 1 failed");
    expect(kept).toEqual({ kind: "ok", value: join(home, "kept", "ledger", "12", HEAD, "ready.txt") });
    rmSync(clone, { recursive: true, force: true });
    mkdirSync(join(clone, ".git"), { recursive: true });
    expect(await readKept(at, "ready.txt")).toEqual({ kind: "ok", value: "row 1 failed" });
    expect(existsSync(join(clone, ".claude"))).toBe(false);
  });
});

describe("moveFormerRecords: the records an older factory kept in the clone", () => {
  const former = () => join(clone, ".claude", "runs");

  function plantFormer(change: string, file: string, text: string): void {
    mkdirSync(join(former(), change, HEAD), { recursive: true });
    writeFileSync(join(former(), change, HEAD, file), text);
  }

  it("moves each change's folder to the new home, so the next read finds it, and leaves the pid files", async () => {
    plantFormer("12", "act-on.json", "[]\n");
    plantFormer("14", "verify.txt", "verify failed\n");
    writeFileSync(join(former(), "reviewer-12.pid"), "4242");
    const moved = await moveFormerRecords({ clone, recordsDir: records() });
    expect(moved).toEqual({ count: 2, problems: [] });
    expect(await readKept({ recordsDir: records(), change: 12, head: HEAD }, "act-on.json")).toEqual({
      kind: "ok",
      value: "[]\n",
    });
    expect(await readKept({ recordsDir: records(), change: 14, head: HEAD }, "verify.txt")).toMatchObject({
      kind: "ok",
    });
    expect(existsSync(join(former(), "12"))).toBe(false);
    expect(existsSync(join(former(), "14"))).toBe(false);
    expect(readFileSync(join(former(), "reviewer-12.pid"), "utf8")).toBe("4242");
  });

  it("never overwrites a record the new home already holds, and a second pass moves nothing", async () => {
    plantFormer("12", "act-on.json", "old\n");
    plantFormer("12", "ready.txt", "only in the clone\n");
    const at = { recordsDir: records(), change: 12, head: HEAD };
    expect((await keepText(at, "act-on.json", "new\n")).kind).toBe("ok");
    expect(await moveFormerRecords({ clone, recordsDir: records() })).toEqual({ count: 1, problems: [] });
    expect(await readKept(at, "act-on.json")).toEqual({ kind: "ok", value: "new\n" });
    expect(await readKept(at, "ready.txt")).toEqual({ kind: "ok", value: "only in the clone\n" });
    expect(await moveFormerRecords({ clone, recordsDir: records() })).toEqual({ count: 0, problems: [] });
  });

  it("moves nothing from a clone that never kept records", async () => {
    expect(await moveFormerRecords({ clone, recordsDir: records() })).toEqual({ count: 0, problems: [] });
  });
});

describe("pruneKept: a change's records go 30 days after its merge", () => {
  const now = Date.parse("2026-12-06T10:00:00Z");
  const at = (days: number) => new Date(now - days * DAY).toISOString();

  async function keptFor(change: number): Promise<void> {
    expect((await keepText({ recordsDir: records(), change, head: HEAD }, "act-on.json", "[]\n")).kind).toBe("ok");
  }

  it("deletes the folder of a change merged more than KEPT_DAYS ago, and keeps a younger one and an unmerged one", async () => {
    expect(KEPT_DAYS).toBe(30);
    await keptFor(7);
    await keptFor(8);
    await keptFor(9);
    expect((await markMerged({ recordsDir: records(), change: 7, at: at(31) })).kind).toBe("ok");
    expect((await markMerged({ recordsDir: records(), change: 8, at: at(29) })).kind).toBe("ok");
    expect(await markMerged({ recordsDir: records(), change: 10, at: at(31) })).toEqual({
      kind: "ok",
      value: "nothing kept",
    });
    expect(existsSync(join(records(), "10"))).toBe(false);
    const pruned = await pruneKept({ recordsDir: records(), now });
    expect(pruned).toEqual({ count: 1, problems: [] });
    expect(existsSync(join(records(), "7"))).toBe(false);
    expect(existsSync(join(records(), "8", HEAD, "act-on.json"))).toBe(true);
    expect(existsSync(join(records(), "9", HEAD, "act-on.json"))).toBe(true);
  });

  it("keeps a change whose merge mark it cannot read, and says so", async () => {
    await keptFor(7);
    writeFileSync(join(records(), "7", "merged.json"), "not json");
    const pruned = await pruneKept({ recordsDir: records(), now });
    expect(pruned.count).toBe(0);
    expect(pruned.problems).toEqual([expect.stringContaining("7")]);
    expect(existsSync(join(records(), "7", HEAD))).toBe(true);
  });

  it("prunes nothing when no records were ever kept", async () => {
    expect(await pruneKept({ recordsDir: records(), now })).toEqual({ count: 0, problems: [] });
  });
});
