import { posix } from "node:path";
import { isDoc } from "../src/core/facts.js";
import type { Lane } from "../src/core/lane-order.js";

const SAID = '"yes" (the operator, round 1)';
const NOT = '"no" (the operator, round 1)';

const SETS: Partial<Record<Lane, string>> = { bug: "defect", feature: "new-behaviour" };

function plannedFor(lane: Lane): readonly string[] {
  return lane === "tiny" ? ["README.md"] : ["src/a.ts"];
}

export function factsBlock(lane: Lane, planned: readonly string[] = plannedFor(lane)): string {
  const docs = planned.every(isDoc);
  const grill = (name: string): string => {
    if (SETS[lane] === name) {
      return `- ${name}: yes — ${SAID}`;
    }
    return docs ? `- ${name}: no — n/a, only docs planned` : `- ${name}: no — ${NOT}`;
  };
  const door = lane === "one-way door" ? `yes — ${planned[0] ?? ""}` : "no — no Planned file under lanes.oneWayDoor";
  const modules = new Set(planned.map((p) => posix.dirname(p))).size;
  return [
    "## Facts",
    "",
    `- door-path: ${door}`,
    `- docs-only: ${docs ? "yes" : "no"} — ${planned.join(", ")}`,
    `- modules: ${modules} — ${planned.join(", ")}`,
    grill("stored-data"),
    grill("public-contract"),
    grill("deploy-step"),
    grill("new-behaviour"),
    grill("defect"),
    "- open-questions: 0 — grill round 1",
  ].join("\n");
}

export function laneSections(lane: Lane, planned: readonly string[] = plannedFor(lane)): string {
  return `${factsBlock(lane, planned)}\n\n## Planned files\n\n${planned.map((p) => `- ${p}`).join("\n")}\n`;
}
