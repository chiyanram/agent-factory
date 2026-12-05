import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { DEFAULT_LANES } from "../src/core/lane.js";
import { LOOP_GUARD } from "../src/core/dispatch/orchestrator-loop.js";
import { lock } from "../src/core/dispatch/pass-lock.js";
import { record } from "../src/core/dispatch/records.js";
import { specNext } from "../src/core/dispatch/spec-next.js";
import { checkSpec, type Spec } from "../src/core/spec.js";
import { start } from "../src/core/start.js";
import { tempDir } from "./temp.js";
import { laneSections } from "./spec-facts.js";
import type { Lane } from "../src/core/lane-order.js";

const text = (lane: Lane): string =>
  [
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
    "One check in the service.",
    "",
    laneSections(lane),
  ].join("\n");

function specOf(lane: Lane): Spec {
  const checked = checkSpec(text(lane));
  if (checked.kind !== "ok") {
    throw new Error(`the fixture spec is not ready: ${JSON.stringify(checked)}`);
  }
  return checked.spec;
}

const LINE = "next: agent-factory dispatch ledger starts the design review; no orchestrator loop runs for ledger";
const NOW = Date.parse("2026-11-07T10:00:00Z");

let home = "";
beforeEach(() => {
  home = tempDir("spec-next-");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const where = () => ({ home, project: "ledger", ticket: "PROJ-1" });
const started = () =>
  start({ where: where(), by: "ram", via: "terminal", at: "2026-11-07T07:00:00Z", branch: "absent", confirmed: false });
const next = (spec: Spec) => specNext({ ...where(), spec, lanes: DEFAULT_LANES, now: NOW });

describe("the line `spec` adds once a spec passes", () => {
  it("names dispatch for a STARTed ticket whose design review is due and no loop runs", async () => {
    await started();
    expect(await next(specOf("bug"))).toBe(LINE);
  });

  it("says nothing while a loop runs, since its next pass starts the review", async () => {
    await started();
    const held = await lock({ home, project: "ledger", guard: LOOP_GUARD });
    try {
      expect(await next(specOf("bug"))).toBe("");
    } finally {
      if (held.kind === "held") {
        await held.release();
      }
    }
  });

  it("says nothing with no START, or in a lane with no design review", async () => {
    expect(await next(specOf("bug"))).toBe("");
    await started();
    expect(await next(specOf("tiny"))).toBe("");
  });

  it("says nothing once the design review of this spec text ran", async () => {
    await started();
    const spec = specOf("bug");
    const ended = { kind: "design-ended", spec: spec.hash, outcome: "done", reason: "done", why: "" } as const;
    const both = { findings: [], kept: [] };
    await record({ where: where(), event: { at: "2026-11-07T08:00:00Z", step: "review", ...ended, ...both } });
    await record({ where: where(), event: { at: "2026-11-07T08:10:00Z", step: "verify", ...ended, ...both } });
    expect(await next(spec)).toBe("");
  });
});
