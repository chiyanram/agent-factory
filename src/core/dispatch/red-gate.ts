// red-gate — what a red gate does, sorted before any implementer run (ADR-0030, which amends ADR-0024 R2). Pure. A red
// is sorted on hard signals only, never on a guess from a log's words:
//
//   infra     every failed job failed for the infrastructure: the git host's failure reason for the job is not a
//             script failure (GitLab's runner_system_failure, stuck_or_timeout_failure, a job never picked up; GitHub's
//             startup_failure), or the runner's own last exit line names an exit the project file lists in infraExit
//             (a service that never turned healthy, or a timeout before any test ran, is the project's own exit to
//             list), or the local verifier's record says oom_killed
//   code      a failed job is a script failure whose exit is not listed
//   unknown   anything else: no reason, an unknown failure, a timeout once the script ran, a job no log or reason names
//
// An infra red runs the gate again once at its head, with no implementer run and no CI round spent; a second infra red
// at the same head goes to the person, with the evidence. Code and unknown go to the implementer as a CI round, as
// before, and 2 CI rounds end in needs-human. A canceled pipeline is no red: it waits for a person (ci-wait.ts).

import type { FailedJob, JobLog } from "../forge/types.js";
import type { Summary } from "./records.js";
import type { Action } from "./table.js";

export const MAX_CI_ROUNDS = 2;

export type RedSort =
  | { readonly kind: "infra"; readonly why: string }
  | { readonly kind: "code" }
  | { readonly kind: "unknown" };

export const UNSORTED: RedSort = { kind: "unknown" };

const SCRIPT_FAILURES: ReadonlySet<string> = new Set(["script_failure", "failure"]);

const NO_SIGNAL: ReadonlySet<string> = new Set([
  "",
  "unknown_failure",
  "job_execution_timeout",
  "timed_out",
  "cancelled",
  "action_required",
]);

const RUNNER_EXIT = /^.*(?:ERROR: Job failed: exit code|##\[error\]Process completed with exit code) (\d+)\.?\s*$/gm;

export function exitCodeOf(log: JobLog): number | "none" {
  const all = log.kind === "tail" ? [...log.text.matchAll(RUNNER_EXIT)] : [];
  const last = all.at(-1)?.[1];
  return last === undefined ? "none" : Number(last);
}

function listedExit(job: FailedJob, infraExit: readonly number[]): RedSort | "none" {
  const exit = exitCodeOf(job.log);
  return exit !== "none" && infraExit.includes(exit)
    ? { kind: "infra", why: `${job.name} exited ${exit}, an exit the project file lists as infrastructure` }
    : "none";
}

function jobSort(job: FailedJob, infraExit: readonly number[]): RedSort {
  const listed = listedExit(job, infraExit);
  const reason = job.reason ?? "";
  if (listed !== "none") {
    return listed;
  }
  if (SCRIPT_FAILURES.has(reason)) {
    return { kind: "code" };
  }
  return NO_SIGNAL.has(reason)
    ? UNSORTED
    : { kind: "infra", why: `${job.name} failed with ${reason}, not a script failure` };
}

function infraWhy(sorts: readonly RedSort[]): string {
  const whys = sorts.flatMap((s) => (s.kind === "infra" ? [s.why] : []));
  return sorts.length > 0 && whys.length === sorts.length ? whys.join("; ") : "";
}

export function sortRed(jobs: readonly FailedJob[], infraExit: readonly number[]): RedSort {
  const sorts = jobs.map((j) => jobSort(j, infraExit));
  if (sorts.some((s) => s.kind === "code")) {
    return { kind: "code" };
  }
  const why = infraWhy(sorts);
  return why === "" ? UNSORTED : { kind: "infra", why };
}

export function verifierSort(v: Summary["lastVerify"]): RedSort {
  return v.kind === "ended" && v.oomKilled === true
    ? { kind: "infra", why: "the local verifier was killed for memory (oom_killed)" }
    : UNSORTED;
}

function infraAction(why: string, head: string, rerun: string): Action {
  return rerun === head
    ? {
        kind: "needs-human",
        why: `the gate is red from the infrastructure again after one re-run at ${head.slice(0, 8)}: ${why}`,
      }
    : {
        kind: "rerun",
        head,
        why: `the gate is red from the infrastructure (${why}); it runs again once, with no implementer run`,
      };
}

function codeAction(failed: "forge" | "verifier", head: string, ciRounds: number): Action {
  if (ciRounds >= MAX_CI_ROUNDS) {
    return { kind: "needs-human", why: `CI is still red after ${ciRounds} CI rounds` };
  }
  return failed === "forge"
    ? { kind: "writer", task: { kind: "ci-red", head }, why: "CI is red at this head" }
    : { kind: "writer", task: { kind: "verify-failed", head }, why: "the local verifier failed at this head" };
}

export function gateRed(input: {
  readonly failed: "forge" | "verifier";
  readonly head: string;
  readonly sort: RedSort;
  readonly rerun: string;
  readonly ciRounds: number;
}): Action {
  return input.sort.kind === "infra"
    ? infraAction(input.sort.why, input.head, input.rerun)
    : codeAction(input.failed, input.head, input.ciRounds);
}
