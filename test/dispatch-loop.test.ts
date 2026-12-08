import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { approve } from "../src/core/approval.js";
import { DEFAULT_LANES } from "../src/core/lane.js";
import { NO_CAPS } from "../src/core/dispatch/caps.js";
import { headed } from "../src/core/dispatch/last-poll.js";
import { record } from "../src/core/dispatch/records.js";
import {
  heldBack,
  LOOP_GUARD,
  loopFile,
  failureOf,
  MAX_FAILED_PASSES,
  orchestratorLoop,
  pace,
} from "../src/core/dispatch/orchestrator-loop.js";
import { STEPS_TODAY, type Steps } from "../src/core/dispatch/steps.js";
import { lock } from "../src/core/dispatch/pass-lock.js";
import { sleeper, wake, wakeFile, WAKE_STEP_MS, type Rest } from "../src/core/dispatch/wake.js";
import type { TickSetup } from "../src/core/dispatch/tick.js";
import { NO_SPEND } from "../src/core/dispatch/spend.js";
import type { Call, Runner } from "../src/core/forge/api.js";
import { github } from "../src/core/forge/github.js";
import type { Changes, Forge, OpenChange } from "../src/core/forge/types.js";
import { NO_NOTIFY, type Ping } from "../src/core/notify.js";
import { specHash } from "../src/core/spec.js";
import { start } from "../src/core/start.js";
import { tempDir } from "./temp.js";
import { noRunFolder } from "./run-folder.js";
import { laneSections } from "./spec-facts.js";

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
  laneSections("feature"),
].join("\n");
const H = "1".repeat(40);
const team = [{ name: "ram", level: "maintainer", bot: false }] as const;

let home = "";
beforeEach(() => {
  home = tempDir("factory-loop-");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

async function approved(): Promise<void> {
  const where = { home, project: "ledger", ticket: "PROJ-1" };
  await start({ where, by: "ram", via: "terminal", at: "2026-11-07T07:00:00Z", branch: "absent", confirmed: false });
  mkdirSync(join(home, "specs", "ledger", "PROJ-1"), { recursive: true });
  writeFileSync(join(home, "specs", "ledger", "PROJ-1", "spec.md"), SPEC);
  const done = await approve({ where, seenHash: specHash(SPEC), by: "ram", at: "2026-11-07T08:00:00Z" });
  expect(done.kind).toBe("approved");
}

const open = (over: Partial<OpenChange> = {}): OpenChange => ({
  number: 12,
  branch: "factory/PROJ-1",
  fork: false,
  head: H,
  draft: true,
  labels: [],
  pipeline: { kind: "running" },
  mergeable: "clean",
  comments: [],
  ...over,
});

const notUsed = async (): Promise<{ readonly kind: "failed"; readonly reason: string }> => ({
  kind: "failed",
  reason: "not used in these tests",
});

function forge(now: () => Changes | "down"): Forge {
  return {
    name: "github",
    mark: "#",
    me: async () => ({ kind: "ok", value: "ram" }),
    change: notUsed,
    landed: async () => ({ kind: "ok", value: { at: "2026-11-07T10:00:00Z", sha: "a".repeat(40), by: "ram" } }),
    defaultBranch: notUsed,
    branchExists: async () => ({ kind: "ok", value: false }),
    branchState: async () => ({ kind: "ok", value: "none" }),
    issueState: async () => ({ kind: "ok", value: "open" }),
    issueBody: notUsed,
    setIssueBody: notUsed,
    openChange: notUsed,
    notes: notUsed,
    setBody: notUsed,
    lineFinding: notUsed,
    status: notUsed,
    ciConfig: notUsed,
    waiting: async () => ({ kind: "ok", value: [] }),
    claimed: notUsed,
    changes: async () => {
      const c = now();
      return c === "down" ? { kind: "failed", reason: "the git host is down" } : { kind: "ok", value: c };
    },
    failedJobs: notUsed,
    retryJobs: notUsed,
    addLabel: async () => ({ kind: "ok" }),
    removeLabel: async () => ({ kind: "ok" }),
    note: async () => ({ kind: "ok" }),
  };
}

const DONE = { outcome: "done", reason: "done" } as const;
const ASKED = { outcome: "asked", reason: "asked" } as const;

function writer(outcome: "done" | "asked", runs: string[]): Steps {
  return {
    ...STEPS_TODAY,
    writer: {
      kind: "available",
      folder: noRunFolder,
      run: async (input) => (
        runs.push(input.ticket),
        {
          kind: "ok",
          value: { head: H, ...(outcome === "done" ? DONE : ASKED), patch: "p1", evidence: [], hung: false },
        }
      ),
    },
  };
}

type Loop = { readonly slept: number[]; readonly lines: string[] };
type Made = Loop & { readonly run: () => ReturnType<typeof orchestratorLoop>; readonly order: string[] };
type OnSleep = () => void | Promise<void>;

function tickSetup(gitHost: Forge, steps: Steps, lines: string[], over: Partial<TickSetup>): TickSetup {
  return {
    home,
    project: "ledger",
    gate: "forge-ci",
    forge: gitHost,
    label: "agent::claimed",
    steps,
    now: () => Date.parse("2026-11-07T10:00:00Z"),
    quietMinutes: 30,
    caps: NO_CAPS,
    pollMinutes: 7,
    repo: "chiyanram/ledger",
    notify: NO_NOTIFY,
    dryRun: false,
    log: (l) => lines.push(l),
    lanes: DEFAULT_LANES.map((l) => ({
      name: l.name,
      approval: l.approval,
      lenses: l.lenses,
      designReview: false,
      qa: false,
    })),
    ...over,
  };
}

type Rests = (timer: (ms: number) => Promise<void>) => Rest;
const PLAIN: Rests = (timer) => timer;
const AS_THE_CLI: Rests = (timer) => sleeper({ home, project: "ledger", service: true, timer });

function looping(
  service: boolean,
  onSleep: OnSleep,
  setupOf: (lines: string[]) => () => TickSetup,
  rests: Rests = PLAIN,
): Made {
  const slept: number[] = [];
  const lines: string[] = [];
  const order: string[] = [];
  const setup = setupOf(lines);
  const timer = async (ms: number): Promise<void> => {
    slept.push(ms);
    await onSleep();
  };
  const run = () =>
    orchestratorLoop({
      home,
      project: "ledger",
      pollMinutes: 7,
      service,
      setup: async () => {
        order.push(existsSync(loopFile(home, "ledger")) ? "pass, loop file held" : "pass");
        return { kind: "ok", value: setup() };
      },
      sweep: async () => {
        order.push(existsSync(loopFile(home, "ledger")) ? "sweep, loop file held" : "sweep");
      },
      sleep: rests(timer),
      log: (l) => lines.push(l),
      now: () => Date.parse("2026-11-07T10:00:00Z"),
    });
  return { slept, lines, order, run };
}

function loopWith(
  changes: () => Changes | "down",
  steps: Steps = STEPS_TODAY,
  over: Partial<TickSetup> = {},
  gitHost: Forge = forge(changes),
  onSleep: () => void = () => undefined,
): Made {
  return looping(false, onSleep, (lines) => {
    const setup = tickSetup(gitHost, steps, lines, over);
    return () => setup;
  });
}

function serviceLoop(input: {
  readonly gitHost: Forge;
  readonly steps: Steps;
  readonly onSleep: OnSleep;
  readonly live: () => Partial<TickSetup>;
  readonly rests?: Rests;
}): Made {
  return looping(
    true,
    input.onSleep,
    (lines) => {
      const setup = tickSetup(input.gitHost, input.steps, lines, {});
      return () => ({ ...setup, ...input.live() });
    },
    input.rests,
  );
}

describe("the orchestrator loop (#305)", () => {
  it("with no ticket in flight, ends after its first pass, with no wait, and leaves no loop file", async () => {
    const loop = loopWith(() => ({ team, open: [], merged: [] }));
    expect(await loop.run()).toEqual({ kind: "ok", value: { passes: 1, failedActions: false, held: [] } });
    expect(loop.slept).toEqual([]);
    expect(loop.lines).toContain("no ticket is in flight; the orchestrator loop ends");
    expect(existsSync(loopFile(home, "ledger"))).toBe(false);
  });

  it("never opens a ticket: a change on factory/<ticket> with no START or approval is not in flight (P8)", async () => {
    const loop = loopWith(() => ({ team, open: [open()], merged: [] }));
    expect(await loop.run()).toMatchObject({ kind: "ok", value: { passes: 1 } });
    expect(loop.slept).toEqual([]);
  });

  it("runs the next pass at once after a run it started, then ends after the pass that sees the change merged", async () => {
    await approved();
    const runs: string[] = [];
    let pass = 0;
    const loop = loopWith(
      () => {
        pass += 1;
        return pass <= 2
          ? { team, open: [open()], merged: [] }
          : {
              team,
              open: [],
              merged: [{ number: 12, branch: "factory/PROJ-1", fork: false }],
            };
      },
      writer("done", runs),
    );
    expect(await loop.run()).toMatchObject({ kind: "ok", value: { passes: 2 } });
    expect(runs).toEqual(["PROJ-1"]);
    expect(loop.slept).toEqual([]);
    expect(loop.lines).toContain("in flight: PROJ-1; next pass now");
  });

  it("ends after the pass that pings the person the writer asked: one pass more, at once (#672)", async () => {
    await approved();
    const runs: string[] = [];
    const asked = { body: "[writer] OPEN: which port?", author: { name: "ram" }, at: "2026-11-07T09:30:00Z" };
    const loop = loopWith(
      () => ({ team, open: [open({ comments: runs.length > 0 ? [asked] : [] })], merged: [] }),
      writer("asked", runs),
    );
    expect(await loop.run()).toEqual({ kind: "ok", value: { passes: 2, failedActions: false, held: [] } });
    expect(runs).toEqual(["PROJ-1"]);
    expect(loop.slept).toEqual([]);
  });

  it("ends after the pass that stops the ticket at needs-human, and on a ticket waiting for its approval", async () => {
    await approved();
    const loop = loopWith(() => ({ team, open: [open({ labels: ["needs-human"] })], merged: [] }));
    expect(await loop.run()).toMatchObject({ kind: "ok", value: { passes: 1 } });
    writeFileSync(join(home, "specs", "ledger", "PROJ-1", "spec.md"), SPEC.replace("409", "423"));
    const waiting = loopWith(() => ({ team, open: [open()], merged: [] }));
    expect(await waiting.run()).toMatchObject({ kind: "ok", value: { passes: 1 } });
    expect(waiting.slept).toEqual([]);
  });

  it("removes what a dead run left once, at its start, under the loop lock and before its first pass", async () => {
    const loop = loopWith(() => ({ team, open: [open()], merged: [] }));
    await loop.run();
    expect(loop.order).toEqual(["sweep, loop file held", "pass, loop file held"]);
    const failing = loopWith(() => "down");
    await failing.run();
    expect(failing.order).toEqual(["sweep, loop file held", ...Array(MAX_FAILED_PASSES).fill("pass, loop file held")]);
  });

  it("sweeps nothing when another loop holds the project", async () => {
    const held = await lock({ home, project: "ledger", guard: LOOP_GUARD });
    const loop = loopWith(() => ({ team, open: [], merged: [] }));
    expect((await loop.run()).kind).toBe("failed");
    expect(loop.order).toEqual([]);
    if (held.kind === "held") {
      await held.release();
    }
  });

  it("refuses a second loop for the project while one runs; takes over the file of a loop that died", async () => {
    const held = await lock({ home, project: "ledger", guard: LOOP_GUARD });
    expect(held.kind).toBe("held");
    const loop = loopWith(() => ({ team, open: [], merged: [] }));
    expect(await loop.run()).toEqual({
      kind: "failed",
      reason: `another orchestrator loop (pid ${process.pid}) is running for ledger`,
    });
    expect(loop.lines).toEqual([]);
    if (held.kind === "held") {
      await held.release();
    }
    writeFileSync(loopFile(home, "ledger"), "999999999:dead");
    expect(await loop.run()).toMatchObject({ kind: "ok" });
  });

  it(`tries a failed pass again, and ends after ${MAX_FAILED_PASSES} in a row`, async () => {
    await approved();
    const loop = loopWith(() => "down");
    expect(await loop.run()).toEqual({
      kind: "failed",
      reason: `${MAX_FAILED_PASSES} passes in a row failed; the orchestrator loop ends`,
    });
    expect(loop.slept.length).toBe(MAX_FAILED_PASSES - 1);
    expect(existsSync(loopFile(home, "ledger"))).toBe(false);
  });

  it("ends after a pass whose run's step is not set up, saying which and what to do, in its log and in status", async () => {
    await approved();
    const loop = loopWith(() => ({ team, open: [open()], merged: [] }));
    const why =
      "the writer is not set up: the writer's box is not built yet (#113); set it up, then run `agent-factory dispatch ledger` again";
    expect(await loop.run()).toEqual({ kind: "ok", value: { passes: 1, failedActions: false, held: [why] } });
    expect(loop.slept).toEqual([]);
    expect(loop.lines).toContain(`no run could start; the orchestrator loop ends: ${why}`);
    expect(await statusLine()).toBe(
      `no orchestrator loop running; the last loop ended at 2026-11-07T10:00:00.000Z: ${why}; posted #12`,
    );
  });

  it("ends after a pass the project-day cap holds, to run again tomorrow", async () => {
    await approved();
    await spent("2026-11-07T09:00:00Z", 2, 10);
    const runs: string[] = [];
    const caps = { ...NO_CAPS, day: { usd: 1, tokens: "none" as const } };
    const loop = loopWith(() => ({ team, open: [open()], merged: [] }), writer("done", runs), { caps });
    const ended = await loop.run();
    expect(runs).toEqual([]);
    expect(loop.slept).toEqual([]);
    expect(ended).toMatchObject({
      kind: "ok",
      value: {
        passes: 1,
        held: [expect.stringMatching(/^the project-day cap is reached: today \(2026-11-07, UTC\) /)],
      },
    });
    expect(ended.kind === "ok" ? ended.value.held[0] : "").toMatch(
      /; run `agent-factory dispatch ledger` again tomorrow$/,
    );
    expect(await statusLine()).toMatch(
      /^no orchestrator loop running; the last loop ended at .*: the project-day cap /,
    );
  });

  it("ends after a pass the window's share holds, naming when the window has room", async () => {
    await approved();
    await spent("2026-11-07T06:30:00Z", 0, 700);
    const caps = { ...NO_CAPS, window: { tokens: 500, machineTokens: "none" as const } };
    const loop = loopWith(() => ({ team, open: [open()], merged: [] }), writer("done", []), { caps });
    const ended = await loop.run();
    expect(ended).toMatchObject({
      kind: "ok",
      value: { passes: 1, held: [expect.stringMatching(/^the window is full until 11:30 UTC: in the last 5 h /)] },
    });
    expect(loop.lines.some((l) => l.includes("run `agent-factory dispatch ledger` again then"))).toBe(true);
  });

  it("ends after a pass outside the run hours, saying when they are (#299)", async () => {
    await approved();
    const runs: string[] = [];
    const caps = { ...NO_CAPS, runHours: { from: 22, to: 6, text: "22-06" } };
    const loop = loopWith(() => ({ team, open: [open()], merged: [] }), writer("done", runs), { caps });
    const why = "run hours are 22-06 UTC; run `agent-factory dispatch ledger` again then";
    expect(await loop.run()).toEqual({ kind: "ok", value: { passes: 1, failedActions: false, held: [why] } });
    expect(runs).toEqual([]);
    expect(loop.slept).toEqual([]);
    expect(loop.lines).toContain(`no run could start; the orchestrator loop ends: ${why}`);
    expect(await statusLine()).toBe(
      `no orchestrator loop running; the last loop ended at 2026-11-07T10:00:00.000Z: ${why}; posted #12`,
    );
  });

  it("goes on when one run is held and another starts; a later clean end clears status's stopped line", async () => {
    const writerRun = { kind: "writer", task: { kind: "fix" }, why: "x" } as const;
    const unset = { kind: "unavailable", reason: "no runner" } as const;
    expect(
      heldBack({ project: "ledger", caps: NO_CAPS }, [
        { ticket: "PROJ-1", action: { kind: "ready", head: H }, result: unset },
        { ticket: "PROJ-2", action: writerRun, result: { kind: "ok" } },
      ]),
    ).toEqual([]);
    expect(
      heldBack({ project: "ledger", caps: NO_CAPS }, [
        { ticket: "PROJ-1", action: { kind: "wait", wait: "ci", why: "CI" }, result: unset },
      ]),
    ).toEqual([]);
    await approved();
    expect(await loopWith(() => ({ team, open: [open()], merged: [] })).run()).toMatchObject({
      value: { held: [expect.any(String)] },
    });
    expect(await statusLine()).toMatch(/^no orchestrator loop running; the last loop ended at /);
    const merged = loopWith(() => ({
      team,
      open: [],
      merged: [{ number: 12, branch: "factory/PROJ-1", fork: false }],
    }));
    expect(await merged.run()).toMatchObject({ kind: "ok", value: { held: [] } });
    expect(await statusLine()).toBe(
      "no orchestrator loop running; a person runs `agent-factory dispatch ledger`; posted #12",
    );
  });
});

const POLL = 7 * 60_000;
const NOTHING_LIVE = (): Partial<TickSetup> => ({});
const ENDED = `${MAX_FAILED_PASSES} passes in a row failed; the orchestrator loop ends`;

const AGAIN_BY_HAND = "run `agent-factory dispatch ledger` again";
const beforeFailures = (lines: readonly string[]): readonly string[] => lines.filter((l) => !l.startsWith("pass "));

describe("the orchestrator loop as a service (#999)", () => {
  it("with no ticket in flight it waits and runs a pass again, prints each line once, and starts and writes nothing (P8)", async () => {
    let sleeps = 0;
    let writes = 0;
    const wrote = async (): Promise<{ readonly kind: "ok" }> => {
      writes += 1;
      return { kind: "ok" };
    };
    const changes = (): Changes | "down" => (sleeps >= 3 ? "down" : { team, open: [open()], merged: [] });
    const runs: string[] = [];
    let status = "";
    const loop = serviceLoop({
      gitHost: { ...forge(changes), addLabel: wrote, removeLabel: wrote, note: wrote },
      steps: writer("done", runs),
      onSleep: async () => {
        sleeps += 1;
        status = sleeps === 1 ? await statusLine() : status;
      },
      live: NOTHING_LIVE,
    });
    expect(await loop.run()).toEqual({ kind: "failed", reason: ENDED });
    expect(loop.slept.slice(0, 3)).toEqual([POLL, POLL, POLL]);
    expect(beforeFailures(loop.lines)).toEqual([
      "PROJ-1: wait: the ticket has no START and no approval",
      "no ticket is in flight; next pass in 7 min",
    ]);
    expect(runs).toEqual([]);
    expect(writes).toBe(0);
    expect(status).toContain("orchestrator last ran 5 min ago");
    expect(status).not.toContain("LATE");
  });

  it("a ticket waiting on a person's answer moves on the pass after the answer appears, with no command typed", async () => {
    await approved();
    const runs: string[] = [];
    let sleeps = 0;
    const asked = { body: "[writer] OPEN: which port?", author: { name: "ram" }, at: "2026-11-07T09:30:00Z" };
    const answer = { body: "8080", author: { name: "ram" }, at: "2026-11-07T09:50:00Z" };
    const steps: Steps = {
      ...STEPS_TODAY,
      writer: {
        kind: "available",
        folder: noRunFolder,
        run: async (input) => {
          runs.push(input.ticket);
          const outcome = runs.length === 1 ? ASKED : DONE;
          return { kind: "ok", value: { head: H, ...outcome, patch: "p1", evidence: [], hung: false } };
        },
      },
    };
    const comments = (): OpenChange["comments"] => (runs.length === 0 ? [] : sleeps === 0 ? [asked] : [asked, answer]);
    const changes = (): Changes | "down" =>
      sleeps >= 2 ? "down" : { team, open: [open({ comments: comments() })], merged: [] };
    const loop = serviceLoop({ gitHost: forge(changes), steps, onSleep: () => void (sleeps += 1), live: NOTHING_LIVE });
    expect(await loop.run()).toEqual({ kind: "failed", reason: ENDED });
    expect(runs).toEqual(["PROJ-1", "PROJ-1"]);
    expect(loop.slept[0]).toBe(POLL);
  });

  it("a pass the project-day cap holds does not end it: the run starts on the first pass the cap allows", async () => {
    await approved();
    await spent("2026-11-07T09:00:00Z", 2, 10);
    const runs: string[] = [];
    let sleeps = 0;
    const capped = { ...NO_CAPS, day: { usd: 1, tokens: "none" as const } };
    const changes = (): Changes | "down" => (sleeps >= 3 ? "down" : { team, open: [open()], merged: [] });
    const loop = serviceLoop({
      gitHost: forge(changes),
      steps: writer("done", runs),
      onSleep: () => void (sleeps += 1),
      live: () => ({ caps: sleeps >= 2 ? NO_CAPS : capped }),
    });
    expect(await loop.run()).toEqual({ kind: "failed", reason: ENDED });
    expect(loop.slept.slice(0, 2)).toEqual([POLL, POLL]);
    expect(runs).toEqual(["PROJ-1"]);
    const held = loop.lines.filter((l) => l.includes("the project-day cap is reached"));
    expect(held.map((l) => l.slice(0, l.indexOf(":")))).toEqual(["no new runs", "no run could start"]);
    expect(held.every((l) => l.endsWith("; the service tries again tomorrow"))).toBe(true);
    expect(loop.lines.some((l) => l.includes(AGAIN_BY_HAND))).toBe(false);
    expect(loop.lines.filter((l) => l.startsWith("PROJ-1: writer"))).toHaveLength(1);
  });

  it("a pass outside the run hours does not end it: the run starts on the first pass inside them", async () => {
    await approved();
    const runs: string[] = [];
    let sleeps = 0;
    const night = { ...NO_CAPS, runHours: { from: 22, to: 6, text: "22-06" } };
    const changes = (): Changes | "down" => (sleeps >= 3 ? "down" : { team, open: [open()], merged: [] });
    const loop = serviceLoop({
      gitHost: forge(changes),
      steps: writer("done", runs),
      onSleep: () => void (sleeps += 1),
      live: () => ({ caps: sleeps >= 2 ? NO_CAPS : night }),
    });
    expect(await loop.run()).toEqual({ kind: "failed", reason: ENDED });
    expect(loop.slept.slice(0, 2)).toEqual([POLL, POLL]);
    expect(runs).toEqual(["PROJ-1"]);
    const said = "no run could start: run hours are 22-06 UTC; the service tries again then";
    expect(loop.lines.filter((l) => l === said)).toEqual([said]);
    expect(loop.lines.some((l) => l.includes(AGAIN_BY_HAND))).toBe(false);
  });

  it("a step that is not set up does not end it, and a door's wake ends the wait at the next short step", async () => {
    await approved();
    let sleeps = 0;
    const changes = (): Changes | "down" => (sleeps >= 1 ? "down" : { team, open: [open()], merged: [] });
    const loop = serviceLoop({
      gitHost: forge(changes),
      steps: STEPS_TODAY,
      onSleep: async () => {
        sleeps += 1;
        await wake({ home, project: "ledger" });
      },
      live: NOTHING_LIVE,
      rests: AS_THE_CLI,
    });
    expect(await loop.run()).toEqual({ kind: "failed", reason: ENDED });
    expect(loop.slept).toEqual([WAKE_STEP_MS, POLL, POLL]);
    expect(
      loop.lines.some((l) =>
        /^no run could start: .* is not set up: .*; set it up, then the service tries again$/.test(l),
      ),
    ).toBe(true);
    expect(existsSync(wakeFile(home, "ledger"))).toBe(false);
  });

  it("without the service a loop never reads the wake file, and removes one written during its last pass", async () => {
    const none = (): Changes => ({ team, open: [], merged: [] });
    const gitHost: Forge = {
      ...forge(none),
      changes: async () => {
        await wake({ home, project: "ledger" });
        return { kind: "ok", value: none() };
      },
    };
    const loop = loopWith(none, STEPS_TODAY, {}, gitHost);
    expect(await loop.run()).toMatchObject({ kind: "ok", value: { passes: 1 } });
    expect(loop.slept).toEqual([]);
    expect(loop.lines).toContain("no ticket is in flight; the orchestrator loop ends");
    expect(existsSync(wakeFile(home, "ledger"))).toBe(false);
  });
});

async function doneAtHead(): Promise<void> {
  const where = { home, project: "ledger", ticket: "PROJ-1" };
  await record({
    where,
    event: {
      at: "2026-11-07T09:00:00Z",
      kind: "writer-ended",
      mode: "cleanup",
      head: H,
      outcome: "done",
      reason: "done",
      patch: "p",
      evidence: [],
      hung: false,
    },
  });
  await record({
    where,
    event: { at: "2026-11-07T09:05:00Z", kind: "ready-ended", reason: "done", head: H, passed: true, why: "" },
  });
  await record({
    where,
    event: { at: "2026-11-07T09:10:00Z", kind: "review-ended", reason: "done", head: H, actOn: 0 },
  });
}

function ledgerSteps(runs: string[], ready: () => boolean = () => true): Steps {
  return {
    ...writer("done", runs),
    writer: {
      kind: "available",
      folder: noRunFolder,
      run: async (input) => (
        runs.push(`writer ${input.task.kind}`),
        { kind: "ok", value: { head: H, outcome: "done", reason: "done", patch: "p1", evidence: [], hung: false } }
      ),
    },
    ready: {
      kind: "available",
      run: async () => (runs.push("ready"), { kind: "ok", value: { passed: ready(), why: "e1 failed", human: false } }),
    },
    review: {
      kind: "available",
      run: async () => (runs.push("review"), { kind: "ok", value: { actOn: 0, spend: NO_SPEND } }),
    },
  };
}

describe("a STARTed ticket whose spec is not written yet (#854)", () => {
  it("ends the loop with a ping that names dispatch; after the spec, a dispatch loop runs the design review", async () => {
    const where = { home, project: "ledger", ticket: "PROJ-1" };
    await start({ where, by: "ram", via: "terminal", at: "2026-11-07T07:00:00Z", branch: "absent", confirmed: false });
    const pings: Ping[] = [];
    const designs: string[] = [];
    const steps: Steps = {
      ...STEPS_TODAY,
      designReview: {
        kind: "available",
        run: async (input) => (
          designs.push(input.ticket), { kind: "ok", value: { kind: "done", card: "design-review", findings: [] } }
        ),
      },
    };
    const over: Partial<TickSetup> = {
      notify: async (ping) => (pings.push(ping), { kind: "ok" }),
      lanes: DEFAULT_LANES.map((l) => ({
        name: l.name,
        approval: l.approval,
        lenses: l.lenses,
        designReview: true,
        qa: false,
      })),
    };
    const quiet = () => ({ team, open: [], merged: [] });
    const first = loopWith(quiet, steps, over);
    expect(await first.run()).toMatchObject({ kind: "ok", value: { passes: 1 } });
    expect(designs).toEqual([]);
    expect(pings).toMatchObject([{ kind: "needs-you", ticket: "PROJ-1" }]);
    expect(pings[0]?.kind === "needs-you" ? pings[0].next : "").toContain("agent-factory dispatch <project>");
    mkdirSync(join(home, "specs", "ledger", "PROJ-1"), { recursive: true });
    writeFileSync(join(home, "specs", "ledger", "PROJ-1", "spec.md"), SPEC.replace("feature", "bug"));
    await loopWith(quiet, steps, over).run();
    expect(designs).toEqual(["PROJ-1"]);
  });
});

describe("the orchestrator loop never sleeps after a step it ran itself (#445)", () => {
  it("runs the ledger's writer and ready check with no sleep and no cleanup run, then sleeps on CI before the review (#1004)", async () => {
    await approved();
    const runs: string[] = [];
    let merged = false;
    const loop = loopWith(
      () =>
        merged
          ? { team, open: [], merged: [{ number: 12, branch: "factory/PROJ-1", fork: false }] }
          : { team, open: [open()], merged: [] },
      ledgerSteps(runs),
      {},
      undefined,
      () => {
        merged = true;
      },
    );
    expect(await loop.run()).toMatchObject({ kind: "ok", value: { failedActions: false } });
    expect(runs).toEqual(["writer fix", "ready"]);
    expect(loop.slept).toEqual([7 * 60_000]);
    expect(loop.lines.filter((l) => l === "in flight: PROJ-1; next pass now")).toHaveLength(runs.length);
    expect(loop.lines).toContain("in flight: PROJ-1 (waiting on CI); next pass in 7 min");
  });

  it("sleeps until the provider's reset when every ticket in flight is parked at its usage limit (#707)", async () => {
    await approved();
    let merged = false;
    const parking: Steps = {
      ...STEPS_TODAY,
      writer: {
        kind: "available",
        folder: noRunFolder,
        run: async () => ({
          kind: "ok",
          value: {
            head: H,
            outcome: "parked",
            reason: "usage_limit",
            parked: { until: "2026-11-07T15:00:00Z", said: "You've hit your limit" },
            patch: "",
            evidence: [],
            hung: false,
          },
        }),
      },
    };
    const loop = loopWith(
      () =>
        merged
          ? { team, open: [], merged: [{ number: 12, branch: "factory/PROJ-1", fork: false }] }
          : { team, open: [open()], merged: [] },
      parking,
      {},
      undefined,
      () => {
        merged = true;
      },
    );
    expect(await loop.run()).toMatchObject({ kind: "ok" });
    expect(loop.slept).toEqual([5 * 3_600_000]);
    expect(loop.lines).toContain(
      "in flight: PROJ-1; the provider's usage limit lasts until 2026-11-07T15:00:00Z; next pass in 300 min, when it resets",
    );
  });

  it("waits the poll interval after a pass that only recorded a hold or an unread blocker", () => {
    for (const action of [
      { kind: "blockers-unread", why: "PROJ-0: github: 502" },
      { kind: "held", why: "blocked by PROJ-0 (open, not merged)", ping: true },
    ] as const) {
      expect(pace([{ ticket: "PROJ-1", action, result: { kind: "ok" } }], new Set())).toMatchObject({ kind: "sleep" });
    }
  });

  it("falls back to the poll interval when a step fails the same way twice in a row", async () => {
    const step = { kind: "ready", head: H } as const;
    const failed = { ticket: "PROJ-1", action: step, result: { kind: "failed", reason: "no box" } } as const;
    expect(pace([failed], new Set())).toEqual({ kind: "now" });
    expect(pace([failed], new Set([failureOf(failed)]))).toEqual({ kind: "sleep", repeated: new Set(["PROJ-1"]) });
    expect(pace([failed], new Set(["PROJ-1 ready: the runner died"]))).toEqual({ kind: "now" });
    const ok = { ticket: "PROJ-2", action: { kind: "review", head: H }, result: { kind: "ok" } } as const;
    expect(pace([failed, ok], new Set([failureOf(failed)]))).toEqual({ kind: "now" });
    const unset = { kind: "unavailable", reason: "no runner" } as const;
    expect(
      pace(
        [
          {
            ticket: "PROJ-1",
            action: { kind: "wait", wait: "ci", why: "CI is running at this head" },
            result: { kind: "ok" },
          },
        ],
        new Set(),
      ),
    ).toEqual({
      kind: "sleep",
      repeated: new Set(),
    });
    expect(pace([{ ticket: "PROJ-1", action: step, result: unset }], new Set())).toMatchObject({ kind: "sleep" });
  });

  it("an action that fails the same way twice in a row sleeps the poll interval, never spins", async () => {
    await approved();
    await doneAtHead();
    let tries = 0;
    let merged = false;
    const changes = (): Changes =>
      merged
        ? { team, open: [], merged: [{ number: 12, branch: "factory/PROJ-1", fork: false }] }
        : { team, open: [open({ pipeline: { kind: "success" } })], merged: [] };
    const refusing: Forge = {
      ...forge(changes),
      note: async () => ((tries += 1), { kind: "failed", reason: "the git host refused the note" }),
    };
    const loop = loopWith(changes, STEPS_TODAY, {}, refusing, () => {
      merged = true;
    });
    expect(await loop.run()).toMatchObject({ kind: "ok", value: { failedActions: true } });
    expect(tries).toBeGreaterThanOrEqual(2);
    expect(loop.slept).toEqual([7 * 60_000]);
    expect(loop.lines).toContain("in flight: PROJ-1; next pass now");
    expect(loop.lines).toContain("in flight: PROJ-1 (its step failed the same way twice in a row); next pass in 7 min");
  });

  it("an action that meets the git host's rate limit waits until the limit is over, not now (#62)", async () => {
    const reset = Date.parse("2026-11-07T10:40:00Z");
    const limited = {
      ticket: "PROJ-1",
      action: { kind: "review", head: H },
      result: { kind: "failed", reason: "github: rate limited until 2026-11-07T10:40:00Z: HTTP 403 after 1 try" },
    } as const;
    const ok = {
      ticket: "PROJ-2",
      action: { kind: "writer", task: { kind: "fix" }, why: "x" },
      result: { kind: "ok" },
    } as const;
    expect(pace([ok, limited], new Set())).toEqual({ kind: "limited", until: reset });
  });
});

const NOW = Date.parse("2026-11-07T10:00:00Z");
const RESET = Date.parse("2026-11-07T10:40:00Z");

function gh(now: () => Changes, limit: () => boolean): { readonly calls: Call[]; readonly forge: Forge } {
  const calls: Call[] = [];
  const run: Runner = async (call) => {
    calls.push(call);
    return limit() ? LIMITED : answered(bodyOf(call, now()));
  };
  const client = {
    name: "github",
    bin: "gh",
    env: {},
    run,
    sleep: async () => undefined,
    maxTries: 4,
    now: () => NOW / 1000,
  };
  return { calls, forge: github(client, { owner: "chiyanram", name: "ledger" }) };
}

const answered = (body: unknown, head = "") => ({
  code: 0,
  stdout: `HTTP/2.0 200 OK\r\n${head}\r\n${JSON.stringify(body)}`,
  stderr: "",
});

const LIMITED = answered(
  { errors: [{ message: "API rate limit already exceeded for user ID 15411573." }] },
  `x-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${RESET / 1000}\r\n`,
);

const PAGE = { hasNextPage: false, endCursor: null };
const pulls = (nodes: readonly unknown[]) => ({ data: { repository: { pullRequests: { pageInfo: PAGE, nodes } } } });

const openNode = (o: OpenChange) => ({
  number: o.number,
  isDraft: o.draft,
  headRefOid: o.head,
  headRefName: o.branch,
  isCrossRepository: o.fork,
  mergeable: "MERGEABLE",
  labels: { pageInfo: { hasNextPage: false }, nodes: o.labels.map((name) => ({ name })) },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] },
  comments: {
    pageInfo: { hasPreviousPage: false, startCursor: null },
    nodes: o.comments.map((n) => ({
      body: n.body,
      createdAt: n.at,
      author: { login: n.author.name, __typename: "User" },
    })),
  },
});

const ANSWERS: readonly (readonly [(call: Call) => boolean, (c: Changes) => unknown])[] = [
  [(call) => call.args[2] === "user", () => ({ login: "ram" })],
  [
    (call) => queryOf(call).includes("collaborators"),
    (c) => ({
      data: {
        repository: {
          collaborators: {
            pageInfo: PAGE,
            edges: c.team.map((p) => ({ permission: "ADMIN", node: { login: p.name } })),
          },
        },
      },
    }),
  ],
  [
    (call) => queryOf(call).includes("issues(states: [OPEN]"),
    () => ({ data: { repository: { issues: { pageInfo: PAGE, nodes: [] } } } }),
  ],
  [(call) => queryOf(call).includes("states: [OPEN]"), (c) => pulls(c.open.map(openNode))],
  [
    (call) => queryOf(call).includes("states: [MERGED]"),
    (c) => pulls(c.merged.map((m) => ({ number: m.number, headRefName: m.branch, isCrossRepository: m.fork }))),
  ],
];

const queryOf = (call: Call): string => call.args.find((a) => a.startsWith("query=")) ?? "";

function bodyOf(call: Call, c: Changes): unknown {
  const found = ANSWERS.find(([match]) => match(call));
  return found === undefined ? [{ name: "agent::claimed" }] : found[1](c);
}

describe("the orchestrator loop and the git host's rate limit (#62)", () => {
  it("a pass that did nothing reads the git host once: its login, 3 GraphQL lists and the waiting issues", async () => {
    await approved();
    await doneAtHead();
    let merged = false;
    const said = { body: "go on", author: { name: "ram" }, at: "2026-11-07T09:55:00Z" };
    const host = gh(
      () =>
        merged
          ? { team, open: [], merged: [{ number: 12, branch: "factory/PROJ-1", fork: false }] }
          : { team, open: [open({ labels: ["agent::claimed"], comments: [said] })], merged: [] },
      () => false,
    );
    const marks: number[] = [];
    const loop = loopWith(
      () => "down",
      STEPS_TODAY,
      {},
      host.forge,
      () => {
        marks.push(host.calls.length);
        merged = marks.length >= 2;
      },
    );
    const ended = await loop.run();
    expect(ended).toMatchObject({ kind: "ok", value: { passes: 3 } });
    expect(loop.lines.filter((l) => l.startsWith("PROJ-1: wait: CI"))).toHaveLength(2);
    const [first = 0, second = 0] = marks;
    expect(first).toBe(9);
    const pass2 = host.calls.slice(first, second);
    expect(pass2.map((c) => c.args[2])).toEqual(["user", "graphql", "graphql", "graphql", "graphql"]);
    expect(loop.lines.some((l) => l.includes("label was not read"))).toBe(false);
    expect(host.calls.length - second).toBeLessThanOrEqual(10);
  });

  it("a pass that meets the limit makes one call, and the next pass waits until the reset, with no retry storm", async () => {
    await approved();
    let limited = true;
    const host = gh(
      () => ({ team, open: [], merged: [] }),
      () => limited,
    );
    const loop = loopWith(
      () => "down",
      STEPS_TODAY,
      {},
      host.forge,
      () => {
        limited = false;
      },
    );
    expect(await loop.run()).toMatchObject({ kind: "ok", value: { passes: 2 } });
    expect(loop.slept).toEqual([RESET - NOW]);
    expect(loop.lines[0]).toMatch(
      /^pass 1 failed: github: rate limited until 2026-11-07T10:40:00Z: HTTP 200 after 1 try on user: API rate limit already exceeded for user ID 15411573\./,
    );
    expect(loop.lines).toContain("next pass in 40 min, when the rate limit is over");
    expect(host.calls.length).toBe(1 + 5);
  });
});

function spent(at: string, usd: number, tokens: number): ReturnType<typeof record> {
  return record({
    where: { home, project: "ledger", ticket: "PROJ-9" },
    event: { at, kind: "review-ended", reason: "done", head: H, actOn: 0, spend: { usd, tokens } },
  });
}

function statusLine(): Promise<string> {
  return headed({
    home: { kind: "ok", value: home },
    forge: { ...forge(() => ({ team, open: [], merged: [] })), claimed: async () => ({ kind: "ok", value: [12] }) },
    label: "agent::claimed",
    repo: "chiyanram/ledger",
    now: Date.parse("2026-11-07T10:05:00Z"),
    line: "posted #12",
  });
}
