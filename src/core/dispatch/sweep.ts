// sweep — what a dead run left, removed when the orchestrator starts. A run that dies with the orchestrator (a crash,
// an upgrade, a reboot) never stops its runner nor removes its run folder, so the orchestrator loop does both once, at
// its start, under the project's loop lock and before its first pass (orchestrator-loop.ts), and logs each thing it
// removed:
//   1 on the vm runner, every container with the factory's run label whose run is not alive (box/orphans.ts). The srt
//     runner has no container, so nothing is asked of docker there
//   2 every ready-check and local-verifier folder, box-XXXXXX in <home>/box-runs (ready/boxrun.ts). Those runs are
//     heavy, so the sweep takes the machine's heavy-run slot (heavy.ts) first: while it holds it no such run is using
//     a folder. When another process holds the slot, no folder is removed, and the log says why
// An implementer's run folder, writer-XXXXXX in the same place, is kept: the hand-over of a run that never ended
// names it, and a person decides what becomes of its work (left.ts).
//
// Nothing here throws, and nothing here stops the start: a sweep that cannot remove a thing says so and the loop runs.

import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { chooseBox } from "../box/choose.js";
import { removeOrphans } from "../box/orphans.js";
import type { Docker } from "../box/vm.js";
import { tokenHolder } from "../lock.js";
import { BOX_FOLDER, BOX_RUNS } from "../ready/boxrun.js";
import { machineSlot } from "./heavy.js";

export type Log = (line: string) => void;

export type RunnerSweep = (() => Promise<void>) | "none";

export async function liveRun(run: string): Promise<boolean> {
  return (await tokenHolder(run)).kind === "alive";
}

export function orphanRunners(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly docker: Docker;
  readonly log: Log;
}): RunnerSweep {
  const choice = chooseBox(input.env);
  return choice.kind === "chosen" && choice.place === "vm"
    ? () => removeOrphans({ docker: input.docker, alive: liveRun, log: input.log })
    : "none";
}

async function removeFolder(dir: string, log: Log): Promise<void> {
  const removed = await rm(dir, { recursive: true, force: true }).then(
    () => "",
    (error: unknown) => String(error),
  );
  log(
    removed === "" ? `removed the stale run folder ${dir}` : `could not remove the stale run folder ${dir}: ${removed}`,
  );
}

async function staleFolders(home: string, log: Log): Promise<void> {
  const runs = join(home, BOX_RUNS);
  const names = await readdir(runs).catch(() => [] as string[]);
  for (const name of names.filter((n) => n.startsWith(BOX_FOLDER)).toSorted()) {
    await removeFolder(join(runs, name), log);
  }
}

export async function sweepAtStart(input: {
  readonly home: string;
  readonly boxes: RunnerSweep;
  readonly log: Log;
}): Promise<void> {
  if (input.boxes !== "none") {
    await input.boxes();
  }
  const slot = await machineSlot(input.home);
  if (slot.kind === "busy") {
    input.log(`stale run folders not removed: ${slot.reason}`);
    return;
  }
  try {
    await staleFolders(input.home, input.log);
  } finally {
    await slot.release();
  }
}
