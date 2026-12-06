import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { holder, takeLock, tokenHolder, type Ids } from "../src/core/lock.js";
import { tempDir } from "./temp.js";

let home = "";
beforeEach(() => {
  home = tempDir("factory-lock-");
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(child.stdout);
}

describe("takeLock", () => {
  it("should keep the plugin write lock held by one run when two runs find the same stale lock", async () => {
    const path = join(home, "writes", "ledger", "PROJ-1.lock");
    mkdirSync(join(home, "writes", "ledger"), { recursive: true });
    writeFileSync(path, `${deadPid()}:stale`);
    const both = await Promise.all([takeLock(path), takeLock(path)]);
    expect(both.map((t) => t.kind).toSorted()).toEqual(["busy", "held"]);
  });

  it("should take a stale lock again when a crashed takeover left its takeover lock", async () => {
    const path = join(home, "runs", "ledger", ".lock");
    mkdirSync(join(home, "runs", "ledger"), { recursive: true });
    writeFileSync(path, `${deadPid()}:stale`);
    writeFileSync(`${path}.takeover`, `${deadPid()}:crashed`);
    const first = await takeLock(path);
    const second = await takeLock(path);
    expect([first.kind, second.kind]).toEqual(["busy", "held"]);
  });

  it("should leave a lock another run took over when the first holder releases", async () => {
    const path = join(home, "runs", "ledger", ".lock");
    const first = await takeLock(path);
    writeFileSync(path, "someone-else");
    await (first.kind === "held" ? first.release() : Promise.resolve());
    expect(readFileSync(path, "utf8")).toBe("someone-else");
  });
});

const ME = process.pid;
const THIS_BOOT = "boot-b";

function host(boot: string, started: Readonly<Record<number, string>> = {}): Ids {
  return { boot: async () => boot, started: async (pid) => started[pid] ?? "" };
}

function lockAt(token: string): string {
  const path = join(home, "runs", "ledger", "loop.pid");
  mkdirSync(join(home, "runs", "ledger"), { recursive: true });
  writeFileSync(path, token);
  return path;
}

describe("a lock's holder is the process that took it, not one that got its pid (#1022)", () => {
  it("writes the boot id and the holder's start time into a new lock's token", async () => {
    const path = join(home, "runs", "ledger", "loop.pid");
    const taken = await takeLock(path, host(THIS_BOOT, { [ME]: "4242" }));
    expect(taken.kind).toBe("held");
    expect(readFileSync(path, "utf8")).toMatch(new RegExp(`^${ME}:[0-9a-f-]{36}:${THIS_BOOT}:4242$`));
  });

  it("takes over a lock from an earlier boot, though its pid is alive again", async () => {
    const path = lockAt(`${ME}:left-by-a-reboot:boot-a:4242`);
    const now = host(THIS_BOOT, { [ME]: "4242" });
    expect(await holder(path, Date.now(), now)).toEqual({ kind: "dead" });
    expect((await takeLock(path, now)).kind).toBe("held");
  });

  it("takes over a lock whose pid another process got in this boot", async () => {
    const path = lockAt(`${ME}:left-by-a-crash:${THIS_BOOT}:1111`);
    const now = host(THIS_BOOT, { [ME]: "4242" });
    expect(await holder(path, Date.now(), now)).toEqual({ kind: "dead" });
    expect((await takeLock(path, now)).kind).toBe("held");
  });

  it("refuses while the pid, the boot and the start time are the holder's, and releases only its own token", async () => {
    const path = join(home, "runs", "ledger", "loop.pid");
    const now = host(THIS_BOOT, { [ME]: "4242" });
    const first = await takeLock(path, now);
    expect(await takeLock(path, now)).toEqual({ kind: "busy", holder: { kind: "alive", pid: ME } });
    await (first.kind === "held" ? first.release() : Promise.resolve());
    expect(existsSync(path)).toBe(false);
  });

  it("keeps a lock whose holder's start time cannot be read", async () => {
    const path = lockAt(`${ME}:x:${THIS_BOOT}:4242`);
    expect(await holder(path, Date.now(), host(THIS_BOOT))).toEqual({ kind: "alive", pid: ME });
  });

  it("judges a token in the old form, or one with a boot id and no start time, by the pid alone", async () => {
    const now = host(THIS_BOOT, { [ME]: "4242" });
    const path = lockAt(`${ME}:old-form`);
    expect(await holder(path, Date.now(), now)).toEqual({ kind: "alive", pid: ME });
    expect((await takeLock(path, now)).kind).toBe("busy");
    expect(await holder(lockAt(`${ME}:x:boot-a`), Date.now(), now)).toEqual({ kind: "alive", pid: ME });
    expect(await holder(lockAt(`${ME}:x:${THIS_BOOT}:4242\n`), Date.now(), now)).toEqual({ kind: "alive", pid: ME });
  });

  it("on a host that tells no boot id, writes the old form and judges every token by the pid alone", async () => {
    const untold = host("");
    const path = lockAt(`${ME}:x:boot-a:1111`);
    expect(await holder(path, Date.now(), untold)).toEqual({ kind: "alive", pid: ME });
    const other = join(home, "runs", "ledger", ".lock");
    expect((await takeLock(other, untold)).kind).toBe("held");
    expect(readFileSync(other, "utf8")).toMatch(new RegExp(`^${ME}:[0-9a-f-]{36}$`));
  });

  it.skipIf(!existsSync("/proc/self/stat"))("reads this boot and this process from /proc", async () => {
    const path = join(home, "runs", "ledger", "loop.pid");
    expect((await takeLock(path)).kind).toBe("held");
    const [pid, , boot, started] = readFileSync(path, "utf8").split(":");
    expect(pid).toBe(String(ME));
    expect(boot).toBe(readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());
    expect(started).toMatch(/^\d+$/);
    expect(await holder(path, Date.now())).toEqual({ kind: "alive", pid: ME });
    writeFileSync(path, `${ME}:x:${boot}:${Number(started) + 1}`);
    expect(await holder(path, Date.now())).toEqual({ kind: "dead" });
    writeFileSync(path, `${ME}:x:00000000-0000-0000-0000-000000000000:${started}`);
    expect(await holder(path, Date.now())).toEqual({ kind: "dead" });
  });
});

describe("a token held outside a lock file, such as a runner's run label, is judged as a lock's is", () => {
  it("is alive while its pid, its boot and its start time are the process's", async () => {
    const now = host(THIS_BOOT, { [ME]: "4242" });
    expect(await tokenHolder(`${ME}:run:${THIS_BOOT}:4242`, now)).toEqual({ kind: "alive", pid: ME });
  });

  it("is dead after a reboot, once its pid is another process's, or when its pid is gone", async () => {
    const now = host(THIS_BOOT, { [ME]: "4242" });
    expect(await tokenHolder(`${ME}:run:boot-a:4242`, now)).toEqual({ kind: "dead" });
    expect(await tokenHolder(`${ME}:run:${THIS_BOOT}:1111`, now)).toEqual({ kind: "dead" });
    expect(await tokenHolder(`${deadPid()}:run`, now)).toEqual({ kind: "dead" });
  });

  it("is unknown when it names no pid", async () => {
    expect(await tokenHolder("", host(THIS_BOOT))).toEqual({ kind: "unknown" });
    expect(await tokenHolder("not-a-token", host(THIS_BOOT))).toEqual({ kind: "unknown" });
  });
});
