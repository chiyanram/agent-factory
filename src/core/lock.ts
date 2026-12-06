// lock — one process at a time on a path: the pass and the loop for a project, and a plugin write for a ticket. The
// taker writes its own file holding its token, then links it to the lock path, which fails when the path exists. A lock
// whose holder is dead, or an unreadable one older than ten minutes, is taken over only under a second lock,
// <path>.takeover, taken the same way: the taker checks again under it that the holder is dead, removes the lock and
// links its own, so of two takers that find one stale lock only one holds it. A takeover lock that a crash left is
// removed by the same dead-holder check. Release removes the lock only while it still holds the releaser's token, so a
// holder never removes a lock someone took over from it.
//
// A pid alone does not name the holder: after a reboot, or once the pid is used again, another process answers for a
// dead one, and its lock would look held until a person removed it. So the token also holds the boot id and the
// holder's start time, pid:uuid:boot:start, where the host tells them (Linux: /proc/sys/kernel/random/boot_id and
// field 22 of /proc/<pid>/stat). A holder is alive only while its pid is alive, the boot is this one and the pid's
// start time is the token's. A lock from an earlier boot is dead whatever its pid does now. Where the host tells no
// boot id or start time (macOS), a new token is pid:uuid, and a token in that form is judged by the pid alone, as is
// every token on such a host. So is a token that holds a boot id and no start time. A start time that cannot be read
// for a pid that is alive leaves the lock held: a lock kept too long costs a person one command, and a lock taken from
// a living holder runs two passes at once.
//
// tokenOf and holder are also how a file that is no lock names its writer: a reviewer's run file (review/live.ts).
// tokenHolder judges a token kept anywhere else the same way: a vm runner's run label (box/orphans.ts).

import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { codeOf } from "./field.js";

export type Holder =
  | { readonly kind: "alive"; readonly pid: number }
  | { readonly kind: "dead" }
  | { readonly kind: "unknown" };

export type HeldLock = { readonly kind: "held"; readonly release: () => Promise<void> };

export type Taken =
  | HeldLock
  | { readonly kind: "busy"; readonly holder: Holder }
  | { readonly kind: "failed"; readonly reason: string };

export type Ids = {
  readonly boot: () => Promise<string>;
  readonly started: (pid: number) => Promise<string>;
};

type Token = { readonly pid: number; readonly boot: string; readonly started: string };

const STALE_UNREADABLE_MS = 10 * 60_000;
const START_TIME_AFTER_NAME = 19;

async function textOf(path: string): Promise<string> {
  return readFile(path, "utf8").catch(() => "");
}

function startTime(line: string): string {
  const afterName = line.slice(line.lastIndexOf(")") + 2).split(" ");
  const ticks = afterName[START_TIME_AFTER_NAME] ?? "";
  return /^\d+$/.test(ticks) ? ticks : "";
}

export const PROC: Ids = {
  boot: async () => (await textOf("/proc/sys/kernel/random/boot_id")).trim(),
  started: async (pid) => startTime(await textOf(`/proc/${pid}/stat`)),
};

export async function tokenOf(ids: Ids = PROC): Promise<string> {
  const base = `${process.pid}:${randomUUID()}`;
  const [boot, started] = await Promise.all([ids.boot(), ids.started(process.pid)]);
  return boot === "" || started === "" ? base : `${base}:${boot}:${started}`;
}

function tokenIn(text: string): Token {
  const [pid = "", , boot = "", started = ""] = text.trim().split(":");
  return started === "" ? { pid: Number(pid), boot: "", started: "" } : { pid: Number(pid), boot, started };
}

async function sameProcess(ids: Ids, token: Token): Promise<boolean> {
  const boot = token.boot === "" ? "" : await ids.boot();
  if (boot === "") {
    return true;
  }
  if (boot !== token.boot) {
    return false;
  }
  const started = await ids.started(token.pid);
  return started === "" || started === token.started;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return codeOf(error) === "EPERM";
  }
}

async function living(ids: Ids, token: Token): Promise<Holder> {
  return alive(token.pid) && (await sameProcess(ids, token)) ? { kind: "alive", pid: token.pid } : { kind: "dead" };
}

export async function tokenHolder(text: string, ids: Ids = PROC): Promise<Holder> {
  const token = tokenIn(text);
  return Number.isSafeInteger(token.pid) && token.pid > 0 ? living(ids, token) : { kind: "unknown" };
}

export async function holder(path: string, now: number, ids: Ids = PROC): Promise<Holder> {
  const found = await tokenHolder(await textOf(path), ids);
  if (found.kind !== "unknown") {
    return found;
  }
  const age = await stat(path).then(
    (st) => now - st.mtimeMs,
    () => 0,
  );
  return age > STALE_UNREADABLE_MS ? { kind: "dead" } : { kind: "unknown" };
}

async function linked(mine: string, path: string): Promise<boolean> {
  return link(mine, path).then(
    () => true,
    () => false,
  );
}

async function takeOver(path: string, mine: string, ids: Ids): Promise<boolean> {
  const takeover = `${path}.takeover`;
  if (!(await linked(mine, takeover))) {
    if ((await holder(takeover, Date.now(), ids)).kind === "dead") {
      await rm(takeover, { force: true });
    }
    return false;
  }
  try {
    if ((await holder(path, Date.now(), ids)).kind !== "dead") {
      return false;
    }
    await rm(path, { force: true });
    return await linked(mine, path);
  } finally {
    await rm(takeover, { force: true });
  }
}

async function take(path: string, mine: string, ids: Ids): Promise<boolean> {
  if (await linked(mine, path)) {
    return true;
  }
  return (await holder(path, Date.now(), ids)).kind === "dead" ? takeOver(path, mine, ids) : false;
}

export async function takeLock(path: string, ids: Ids = PROC): Promise<Taken> {
  const token = await tokenOf(ids);
  const mine = `${path}.${randomUUID()}`;
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(mine, token, { mode: 0o600, flag: "wx" });
    const held = await take(path, mine, ids);
    await rm(mine, { force: true });
    if (!held) {
      return { kind: "busy", holder: await holder(path, Date.now(), ids) };
    }
    const release = async (): Promise<void> => {
      const now = await textOf(path);
      if (now === token) {
        await rm(path, { force: true });
      }
    };
    return { kind: "held", release };
  } catch (error: unknown) {
    await rm(mine, { force: true });
    return { kind: "failed", reason: `cannot take ${path}: ${codeOf(error) || String(error)}` };
  }
}
