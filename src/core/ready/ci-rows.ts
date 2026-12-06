// ci-rows — the evidence rows a forge-ci gate leaves to the git host's CI. A row whose program is not one of the
// read-only set (command.ts) runs the project's build or its tests. Under a forge-ci gate CI runs those at the head
// anyway, and the dispatcher waits for CI green before it pings a person, so the ready check starts no second cold
// build for them in a box: the row reads "proven by CI". The read-only rows (grep, cat, git's reads) still run in the
// box, and the floor guard still reads every head. A local gate has no CI to lean on, so every row runs in the box.

import type { Argv, ProjectFile } from "../project.js";
import type { Row } from "./boxrun.js";
import { READ_ONLY_PROGRAMS } from "./command.js";

export type Rerun = Row | "ci" | "none";

export function provenByCi(argv: Argv, project: ProjectFile): boolean {
  return project.gate.kind === "forge-ci" && !READ_ONLY_PROGRAMS.includes(argv[0]);
}

export function boxed(commands: readonly Argv[], project: ProjectFile): readonly Argv[] {
  return commands.filter((c) => !provenByCi(c, project));
}

export function lined(commands: readonly Argv[], rows: readonly Row[], project: ProjectFile): readonly Rerun[] {
  const left = [...rows];
  return commands.map((c) => (provenByCi(c, project) ? "ci" : (left.shift() ?? "none")));
}

export function ranRow(rerun: Rerun | undefined): Row | "none" {
  return rerun === undefined || typeof rerun === "string" ? "none" : rerun;
}
