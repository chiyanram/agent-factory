import type { Lane } from "../src/core/lane-order.js";

export function laneSections(lane: Lane, planned?: readonly string[]): string {
  const files = planned === undefined ? "" : `\n## Planned files\n\n${planned.map((p) => `- ${p}`).join("\n")}\n`;
  return `## Lane\n\n${lane}\n${files}`;
}
