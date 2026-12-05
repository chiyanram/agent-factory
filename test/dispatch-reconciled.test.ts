import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { approve } from "../src/core/approval.js";
import { reconciled } from "../src/core/dispatch/reconciled.js";
import { record } from "../src/core/dispatch/records.js";
import { specHash } from "../src/core/spec.js";
import { start } from "../src/core/start.js";
import { laneSections } from "./spec-facts.js";
import { tempDir } from "./temp.js";

const SPEC = [
  "# PROJ-1: renewals refuse a reserved loan",
  "",
  "## Intent",
  "",
  "A member cannot renew a reserved loan.",
  "",
  "## Acceptance criteria",
  "",
  "1. It answers 409.",
  "",
  "## Design",
  "",
  "One check in the service; no new module.",
  "",
  laneSections("bug"),
].join("\n");

let home = "";
const where = () => ({ home, project: "ledger", ticket: "PROJ-1" });

async function started(at: string): Promise<void> {
  const done = await start({ where: where(), by: "ram", via: "terminal", at, branch: "absent", confirmed: false });
  expect(done.kind).toBe("started");
}

async function approved(at: string): Promise<void> {
  mkdirSync(join(home, "specs", "ledger", "PROJ-1"), { recursive: true });
  writeFileSync(join(home, "specs", "ledger", "PROJ-1", "spec.md"), SPEC);
  const done = await approve({ where: where(), seenHash: specHash(SPEC), by: "ram", at });
  expect(done.kind).toBe("approved");
}

async function merged(at: string): Promise<void> {
  const done = await record({
    where: where(),
    event: { at, kind: "merged", number: 12, sha: "a".repeat(40), by: "mo" },
  });
  expect(done.kind).toBe("ok");
}

beforeEach(() => {
  home = tempDir("factory-reconciled-");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("reconciled", () => {
  it("is a ticket whose merge is recorded after its START and its approval", async () => {
    await started("2026-11-07T07:00:00Z");
    await approved("2026-11-07T08:00:00Z");
    expect(await reconciled(where())).toBe(false);
    await merged("2026-11-07T09:30:00Z");
    expect(await reconciled(where())).toBe(true);
  });

  it("is not a ticket STARTed or approved again after its merge: that is a new build", async () => {
    await started("2026-11-07T07:00:00Z");
    await merged("2026-11-07T09:30:00Z");
    await approved("2026-11-07T10:00:00Z");
    expect(await reconciled(where())).toBe(false);
    rmSync(join(home, "approvals"), { recursive: true });
    rmSync(join(home, "starts"), { recursive: true });
    await started("2026-11-07T10:00:00Z");
    expect(await reconciled(where())).toBe(false);
  });

  it("keeps a ticket whose START it cannot read, so the pass reports it", async () => {
    await merged("2026-11-07T09:30:00Z");
    mkdirSync(join(home, "starts", "ledger"), { recursive: true });
    writeFileSync(join(home, "starts", "ledger", "PROJ-1.json"), "{ not json");
    expect(await reconciled(where())).toBe(false);
  });
});
