import { describe, expect, it } from "vitest";
import { exitCodeOf, gateRed, MAX_CI_ROUNDS, sortRed, UNSORTED, verifierSort } from "../src/core/dispatch/red-gate.js";
import type { FailedJob } from "../src/core/forge/types.js";

const H = "1".repeat(40);
const noLog = { kind: "none", why: "no log" } as const;
const job = (over: Partial<FailedJob> = {}): FailedJob => ({ name: "test", log: noLog, ...over });
const tail = (text: string) => ({ kind: "tail", text }) as const;

describe("sortRed: a red gate sorted on hard signals only", () => {
  it("a host failure reason that is not a script failure is infra, and names the job and the reason", () => {
    for (const reason of ["runner_system_failure", "stuck_or_timeout_failure", "api_failure", "startup_failure"]) {
      expect(sortRed([job({ reason })], [])).toEqual({
        kind: "infra",
        why: `test failed with ${reason}, not a script failure`,
      });
    }
  });

  it("a script failure is code, on either git host", () => {
    expect(sortRed([job({ reason: "script_failure" })], [])).toEqual({ kind: "code" });
    expect(sortRed([job({ reason: "failure" })], [])).toEqual({ kind: "code" });
  });

  it("a timeout once the script ran, an unknown failure, a cancelled job or no reason at all is unknown", () => {
    for (const reason of ["job_execution_timeout", "timed_out", "unknown_failure", "cancelled", undefined]) {
      expect(sortRed([job(reason === undefined ? {} : { reason })], [])).toEqual({ kind: "unknown" });
    }
  });

  it("an exit the project file lists in infraExit is infra, even from a script failure, on either git host", () => {
    const gitlab = job({ reason: "script_failure", log: tail("$ make test\nERROR: Job failed: exit code 137") });
    expect(sortRed([gitlab], [137])).toEqual({
      kind: "infra",
      why: "test exited 137, an exit the project file lists as infrastructure",
    });
    const github = job({ reason: "failure", log: tail("##[error]Process completed with exit code 75.") });
    expect(sortRed([github], [75])).toMatchObject({ kind: "infra" });
    expect(sortRed([gitlab], [])).toEqual({ kind: "code" });
    expect(sortRed([gitlab], [1])).toEqual({ kind: "code" });
  });

  it("a service never healthy and a timeout before any test ran are the project's exits to list (no host signal)", () => {
    const service = job({
      reason: "script_failure",
      log: tail("waiting for postgres\nERROR: Job failed: exit code 3"),
    });
    expect(sortRed([service], [3])).toMatchObject({ kind: "infra", why: expect.stringContaining("exited 3") });
  });

  it("reads the runner's last exit line only, never an exit a test printed", () => {
    expect(exitCodeOf(tail("exit code 137\nERROR: Job failed: exit code 1"))).toBe(1);
    expect(exitCodeOf(tail("the test said exit code 137"))).toBe("none");
    expect(exitCodeOf(noLog)).toBe("none");
  });

  it("is infra only when every failed job is; any code job makes it code; no job read is unknown", () => {
    const infra = job({ name: "e2e", reason: "runner_system_failure" });
    expect(sortRed([infra, job({ reason: "script_failure" })], [])).toEqual({ kind: "code" });
    expect(sortRed([infra, job()], [])).toEqual({ kind: "unknown" });
    expect(sortRed([infra, { ...infra, name: "lint" }], [])).toEqual({
      kind: "infra",
      why: "e2e failed with runner_system_failure, not a script failure; lint failed with runner_system_failure, not a script failure",
    });
    expect(sortRed([], [])).toEqual(UNSORTED);
  });
});

describe("verifierSort: the local verifier's record", () => {
  it("an oom_killed verifier run is infra; any other failed run is unknown", () => {
    expect(verifierSort({ kind: "ended", head: H, passed: false, oomKilled: true })).toEqual({
      kind: "infra",
      why: "the local verifier was killed for memory (oom_killed)",
    });
    expect(verifierSort({ kind: "ended", head: H, passed: false })).toEqual(UNSORTED);
    expect(verifierSort({ kind: "none" })).toEqual(UNSORTED);
  });
});

describe("gateRed: what a red gate does", () => {
  const at = (over: Partial<Parameters<typeof gateRed>[0]> = {}) =>
    gateRed({ failed: "forge", head: H, sort: UNSORTED, rerun: "", ciRounds: 0, ...over });
  const infra = { kind: "infra", why: "test failed with runner_system_failure, not a script failure" } as const;

  it("an infra red runs the gate again once, with no implementer run", () => {
    expect(at({ sort: infra })).toEqual({
      kind: "rerun",
      head: H,
      why: "the gate is red from the infrastructure (test failed with runner_system_failure, not a script failure); it runs again once, with no implementer run",
    });
  });

  it("a second infra red at the same head goes to the person with the evidence, and spends no CI round", () => {
    expect(at({ sort: infra, rerun: H })).toEqual({
      kind: "needs-human",
      why: "the gate is red from the infrastructure again after one re-run at 11111111: test failed with runner_system_failure, not a script failure",
    });
    expect(at({ sort: infra, rerun: H, ciRounds: MAX_CI_ROUNDS })).toMatchObject({
      why: expect.stringContaining("infrastructure again"),
    });
    expect(at({ sort: infra, rerun: "2".repeat(40) })).toMatchObject({ kind: "rerun" });
  });

  it("an infra red reruns even after the CI rounds are spent, since a re-run is no CI round", () => {
    expect(at({ sort: infra, ciRounds: MAX_CI_ROUNDS })).toMatchObject({ kind: "rerun" });
  });

  it("code and unknown go to the implementer as before, within the CI rounds", () => {
    for (const sort of [{ kind: "code" }, UNSORTED] as const) {
      expect(at({ sort })).toEqual({
        kind: "writer",
        task: { kind: "ci-red", head: H },
        why: "CI is red at this head",
      });
      expect(at({ sort, ciRounds: MAX_CI_ROUNDS })).toEqual({
        kind: "needs-human",
        why: `CI is still red after ${MAX_CI_ROUNDS} CI rounds`,
      });
    }
    expect(at({ failed: "verifier" })).toEqual({
      kind: "writer",
      task: { kind: "verify-failed", head: H },
      why: "the local verifier failed at this head",
    });
  });
});
