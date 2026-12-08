// red — an agent-written test is seen to fail where the behaviour it tests is not built, before it counts, because a
// test that passes either way cannot tell the change from its absence. The ready check runs it at a QA head
// (qa-head.ts, for dispatch/writer-task.ts), before the rows run at the head:
//   1 the base is where the branch left the default branch (floor.ts mergeBase)
//   2 the test files the run added or changed, from the head it started at to its own head, are laid over the base's
//     tree in a fresh box (boxrun.ts atBase); a file outside the project's test files is never laid over
//   3 every evidence row runs there, each to its end: a row that exits 0 passes at the base
// A row that passes at the base stops the check for a person, like a test check, naming each such row. A person who
// finds the row's AC keeps behaviour the base already has waives it at this head (waiver.ts), and the check then passes
// over it. A row that fails or runs out of time at the base is red, as it must be.
//
// **Today:** red reads only a row's exit, never why it failed, so a row that fails at the base for a setup error, or
// one that needs the running stack (an API or browser test, which the box does not start), reads as red.
// **Today:** the test-first run's test is not run on the base before the fix; #675 wires that here, with the base as
// where its run started.

import type { Result } from "../forge/api.js";
import { hostGit } from "../git.js";
import { matches } from "../lane.js";
import type { Argv } from "../project.js";
import type { Evidence } from "../report.js";
import { runInBox, type BoxSetup, type Row } from "./boxrun.js";
import { mergeBase, type FloorInput } from "./floor.js";

export type RedFrom = { readonly from: string };

export type RedJob = {
  readonly setup: BoxSetup;
  readonly floor: FloorInput;
  readonly open: { readonly ticket: string; readonly number: number; readonly branch: string };
  readonly from: string;
  readonly evidence: readonly Evidence[];
  readonly commands: readonly Argv[];
  readonly timeoutSeconds: number;
};

export type Red = { readonly kind: "red" } | { readonly kind: "green"; readonly why: string };

const RED: Red = { kind: "red" };

async function laidOver(job: RedJob): Promise<Result<readonly string[]>> {
  const listed = await hostGit({
    args: ["diff", "--name-only", "--no-renames", "--diff-filter=AM", "-z", job.from, job.floor.head],
    repo: { kind: "repo", path: job.floor.repo },
    env: job.floor.env,
    stdin: { kind: "none" },
  });
  if (listed.kind !== "ok") {
    return { kind: "failed", reason: "cannot list the test files the run added, to lay them over the base" };
  }
  const paths = listed.stdout.split("\0").filter((p) => p !== "");
  return { kind: "ok", value: paths.filter((p) => matches(p, job.floor.testFiles)) };
}

export function passedAtBase(rows: readonly Row[]): readonly number[] {
  return rows.flatMap((row, i) => (row.ran.kind === "exited" && row.ran.code === 0 ? [i] : []));
}

export function greenWhy(evidence: readonly Evidence[], passed: readonly number[], base: string): string {
  const rows = passed.map((i) => `row ${i + 1} (${evidence[i]?.criterion ?? ""}): ${evidence[i]?.command ?? ""}`);
  return [
    `${rows.join("; ")} passed at the base ${base.slice(0, 8)}, with the run's tests laid over it: a test for new`,
    "behaviour must fail there first. A person decides: an AC that keeps behaviour the base already has is waived",
    "at this head with agent-factory waive",
  ].join(" ");
}

function judged(job: RedJob, rows: readonly Row[], base: string): Red {
  const passed = passedAtBase(rows);
  return passed.length === 0 ? RED : { kind: "green", why: greenWhy(job.evidence, passed, base) };
}

async function atBase(job: RedJob, base: string): Promise<Result<Red>> {
  const paths = await laidOver(job);
  if (paths.kind === "failed") {
    return paths;
  }
  const rows = await runInBox({
    setup: job.setup,
    ...job.open,
    head: job.floor.head,
    commands: job.commands,
    timeoutSeconds: job.timeoutSeconds,
    atBase: { sha: base, paths: paths.value },
  });
  return rows.kind === "ok" ? { kind: "ok", value: judged(job, rows.value, base) } : rows;
}

export async function redAtBase(job: RedJob): Promise<Result<Red>> {
  if (job.floor.waived === job.floor.head || job.commands.length === 0) {
    return { kind: "ok", value: RED };
  }
  const base = await mergeBase(job.floor);
  return base.kind === "ok" ? atBase(job, base.value) : base;
}
