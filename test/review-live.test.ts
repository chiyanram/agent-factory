import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Ids } from "../src/core/lock.js";
import { holdRun, liveRuns } from "../src/core/review/live.js";
import { tempDir } from "./temp.js";

const ME = process.pid;
const THIS_BOOT = "boot-b";
const NO_SESSIONS = async () => ({ kind: "ok" as const, value: [] as readonly string[] });

let repo = "";
beforeEach(() => {
  repo = tempDir("factory-live-");
  mkdirSync(join(repo, ".claude", "runs"), { recursive: true });
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

function host(boot: string, started: Readonly<Record<number, string>> = {}): Ids {
  return { boot: async () => boot, started: async (pid) => started[pid] ?? "" };
}

function pidFile(run: string): string {
  return join(repo, ".claude", "runs", `${run}.pid`);
}

function live(ids: Ids): Promise<unknown> {
  return liveRuns({ repo, sessions: NO_SESSIONS, ids });
}

describe("a run's pid file names the process that wrote it, not one that got its pid", () => {
  const now = host(THIS_BOOT, { [ME]: "4242" });

  it("does not count a run whose file is from an earlier boot, though its pid is alive again", async () => {
    writeFileSync(pidFile("reviewer-7"), `${ME}:left-by-a-reboot:boot-a:4242`);
    expect(await live(now)).toEqual({ kind: "ok", value: [] });
  });

  it("does not count a run whose pid another process got in this boot", async () => {
    writeFileSync(pidFile("reviewer-7"), `${ME}:left-by-a-crash:${THIS_BOOT}:1111`);
    expect(await live(now)).toEqual({ kind: "ok", value: [] });
  });

  it("counts a run while the pid, the boot and the start time are the file's", async () => {
    writeFileSync(pidFile("reviewer-7"), `${ME}:x:${THIS_BOOT}:4242`);
    expect(await live(now)).toEqual({ kind: "ok", value: ["reviewer-7"] });
  });

  it("judges a file that holds a pid alone by the pid, as before", async () => {
    writeFileSync(pidFile("writer-3"), String(ME));
    writeFileSync(pidFile("reviewer-7"), "999999999");
    writeFileSync(pidFile("reviewer-8"), "not a pid");
    expect(await live(now)).toEqual({ kind: "ok", value: ["writer-3"] });
  });

  it("on a host that tells no boot id, judges every file by the pid alone", async () => {
    writeFileSync(pidFile("reviewer-7"), `${ME}:x:boot-a:1111`);
    expect(await live(host(""))).toEqual({ kind: "ok", value: ["reviewer-7"] });
  });

  it("a reviewer writes the boot id and its start time, is live by them, and removes only its own file", async () => {
    const held = await holdRun({ repo, number: 12, sessions: NO_SESSIONS, maxRuns: 1, ids: now });
    expect(readFileSync(pidFile("reviewer-12"), "utf8")).toMatch(new RegExp(`^${ME}:[0-9a-f-]{36}:${THIS_BOOT}:4242$`));
    expect(await live(now)).toEqual({ kind: "ok", value: ["reviewer-12"] });
    expect(await holdRun({ repo, number: 12, sessions: NO_SESSIONS, maxRuns: 2, ids: now })).toMatchObject({
      kind: "failed",
      reason: "this change already has a live run: reviewer-12",
    });
    await (held.kind === "ok" ? held.value.release() : Promise.resolve());
    expect(existsSync(pidFile("reviewer-12"))).toBe(false);
  });

  it("a reviewer leaves a file that is no longer its own", async () => {
    const held = await holdRun({ repo, number: 12, sessions: NO_SESSIONS, maxRuns: 1, ids: now });
    writeFileSync(pidFile("reviewer-12"), "someone-else");
    await (held.kind === "ok" ? held.value.release() : Promise.resolve());
    expect(readFileSync(pidFile("reviewer-12"), "utf8")).toBe("someone-else");
  });

  it("a reviewer starts on a change whose pid file a reboot left, and that file does not fill the run limit", async () => {
    writeFileSync(pidFile("reviewer-12"), `${ME}:left-by-a-reboot:boot-a:4242`);
    writeFileSync(pidFile("reviewer-13"), `${ME}:left-by-a-reboot:boot-a:4242`);
    const held = await holdRun({ repo, number: 12, sessions: NO_SESSIONS, maxRuns: 1, ids: now });
    expect(held.kind).toBe("ok");
  });

  it("on a host that tells no boot id, a reviewer writes the pid and a mark of its own", async () => {
    await holdRun({ repo, number: 12, sessions: NO_SESSIONS, maxRuns: 1, ids: host("") });
    expect(readFileSync(pidFile("reviewer-12"), "utf8")).toMatch(new RegExp(`^${ME}:[0-9a-f-]{36}$`));
  });
});
