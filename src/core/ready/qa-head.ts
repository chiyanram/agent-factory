// qa-head — what the ready check holds a QA head to (dispatch/writer-task.ts), before any row runs at the head. Both
// read the test files the QA run added or changed, from the head it started at to its own:
//   named  every acceptance criterion has a test that names its id among the lines the run added (ac-named.ts)
//   red    every evidence row fails at the base with those tests laid over it (red.ts)
// Either one that fails stops the check for a person, like a test check, and the rows never run at the head. A
// person's waiver at this head (waiver.ts) takes both off: the person read the tests and lets the change on. A QA test
// that then fails at the head sends the implementer a ready-failed round, as any failed row does.

import type { Result } from "../forge/api.js";
import { hostGit } from "../git.js";
import { addedTestLines, unnamed, unnamedWhy } from "./ac-named.js";
import { redAtBase, type RedJob } from "./red.js";

export type QaJob = RedJob & { readonly criteria: readonly string[] };

export type QaHead = { readonly kind: "pass" } | { readonly kind: "stop"; readonly why: string };

const PASS: QaHead = { kind: "pass" };

async function named(job: QaJob): Promise<Result<QaHead>> {
  const diff = await hostGit({
    args: ["diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", job.from, job.floor.head],
    repo: { kind: "repo", path: job.floor.repo },
    env: job.floor.env,
    stdin: { kind: "none" },
  });
  if (diff.kind !== "ok") {
    return { kind: "failed", reason: "cannot read the lines the QA run added to its tests, to check each AC has one" };
  }
  const missing = unnamed(job.criteria, addedTestLines(diff.stdout, job.floor.testFiles));
  return { kind: "ok", value: missing.length === 0 ? PASS : { kind: "stop", why: unnamedWhy(missing) } };
}

async function red(job: QaJob): Promise<Result<QaHead>> {
  const ran = await redAtBase(job);
  if (ran.kind === "failed") {
    return ran;
  }
  return { kind: "ok", value: ran.value.kind === "red" ? PASS : { kind: "stop", why: ran.value.why } };
}

export async function qaHead(job: QaJob): Promise<Result<QaHead>> {
  if (job.floor.waived === job.floor.head) {
    return { kind: "ok", value: PASS };
  }
  const first = await named(job);
  return first.kind === "ok" && first.value.kind === "pass" ? red(job) : first;
}
