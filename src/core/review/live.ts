// live — one run per change, and at most FACTORY_MAX_RUNS on this machine (GUIDE, Triggers). A run is live while
// the agent CLI's sessions list (src/core/agent/) names its session (a writer: writer-<n>) or its pid file in
// <repo>/.claude/runs/ names a process that is still there. The reviewer writes reviewer-<n>.pid while it runs, so the
// one-run and FACTORY_MAX_RUNS checks see it, and removes it after, only when the file is still its own.
//
// A pid alone does not name the run: after a reboot, or once the pid is used again, another process answers for a
// dead reviewer, and its change would look held and count against FACTORY_MAX_RUNS until a person removed the file.
// So the file holds the token a lock holds (lock.ts): the pid, a mark of its own, and the boot id and the start time
// where the host tells them. A file with a pid alone is judged by the pid.
//
// liveRuns fails when the agent CLI cannot list its sessions, so a caller never reads "unknown" as "none" and releases
// a claim a run still holds.

import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Result } from "../forge/api.js";
import { holder, type Ids, PROC, tokenOf } from "../lock.js";
import { attempt } from "./safe.js";

export type Sessions = () => Promise<Result<readonly string[]>>;

export type Held = { readonly release: () => Promise<void> };

const RUN = /^(writer|reviewer)-\d+$/;

async function pidRuns(dir: string, ids: Ids): Promise<readonly string[]> {
  const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith(".pid"));
  const held = await Promise.all(names.map((name) => holder(join(dir, name), Date.now(), ids)));
  return names.filter((_, at) => held[at]?.kind === "alive").map((name) => name.slice(0, -".pid".length));
}

function refusal(runs: readonly string[], number: number, maxRuns: number): string {
  const mine = runs.find((r) => r === `writer-${number}` || r === `reviewer-${number}`);
  if (mine !== undefined) {
    return `this change already has a live run: ${mine}`;
  }
  return runs.length >= maxRuns
    ? `this machine is at its run limit: ${runs.length} live runs (FACTORY_MAX_RUNS=${maxRuns})`
    : "";
}

export async function liveRuns(input: {
  readonly repo: string;
  readonly sessions: Sessions;
  readonly ids?: Ids;
}): Promise<Result<readonly string[]>> {
  const listed = await input.sessions();
  if (listed.kind === "failed") {
    return listed;
  }
  const pids = await pidRuns(join(input.repo, ".claude", "runs"), input.ids ?? PROC);
  return { kind: "ok", value: [...new Set([...listed.value, ...pids])].filter((r) => RUN.test(r)) };
}

export async function holdRun(input: {
  readonly repo: string;
  readonly number: number;
  readonly sessions: Sessions;
  readonly maxRuns: number;
  readonly ids?: Ids;
}): Promise<Result<Held>> {
  const live = await liveRuns(input);
  if (live.kind === "failed") {
    return live;
  }
  const dir = join(input.repo, ".claude", "runs");
  const runs = live.value;
  const refused = refusal(runs, input.number, input.maxRuns);
  if (refused !== "") {
    return { kind: "failed", reason: refused };
  }
  const file = join(dir, `reviewer-${input.number}.pid`);
  const mine = await tokenOf(input.ids ?? PROC);
  const written = await attempt(async () => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await rm(file, { force: true });
    await writeFile(file, mine, { mode: 0o600, flag: "wx" });
  }, `cannot write ${file}: another reviewer may have started on this change`);
  const release = async (): Promise<void> => {
    if ((await readFile(file, "utf8").catch(() => "")) === mine) {
      await rm(file, { force: true }).catch(() => undefined);
    }
  };
  return written.kind === "ok" ? { kind: "ok", value: { release } } : written;
}
