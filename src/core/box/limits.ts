// limits — the caps every box runs under, so one run cannot take the whole machine: a Gradle build and its
// Testcontainers in the box's own Docker grow until the kernel's OOM killer picks a victim, and with no cap that can
// be dockerd, the egress proxy or the orchestrator. Each cap is a cap-class settings key, read through settingOf; an
// unset key takes its default, so no box ever starts uncapped, and a value that is not a whole number in its range is
// refused with the key's name.
//
//   memoryMiB   the box's memory, its HOME tmpfs and everything its own Docker runs included
//   swapMiB     swap on top of the memory; 0, the default, gives none, so a run past its memory is killed, not slowed
//   cpus        the CPUs the box may use
//   pids        the processes and threads the box may hold, so a fork loop or a thread leak stops at the cap
//   homeMiB     the size of the vm box's HOME, a tmpfs, which counts against its memory
//
// vm-plan.ts hands them to docker run, and srt-plan.ts to systemd-run's user scope on Linux.

import type { Result } from "../forge/api.js";
import { settingName, settingOf } from "../settings/machine.js";
import { BOX_CAP_RANGES, type MachineId } from "../settings/variables.js";

export type BoxCaps = {
  readonly memoryMiB: number;
  readonly swapMiB: number;
  readonly cpus: number;
  readonly pids: number;
  readonly homeMiB: number;
};

export const DEFAULT_BOX_CAPS: BoxCaps = { memoryMiB: 8192, swapMiB: 0, cpus: 4, pids: 4096, homeMiB: 1024 };

const KEYS: Readonly<Record<keyof BoxCaps, MachineId>> = {
  memoryMiB: "box.memoryMiB",
  swapMiB: "box.swapMiB",
  cpus: "box.cpus",
  pids: "box.pids",
  homeMiB: "box.homeMiB",
};

const NAMES = ["memoryMiB", "swapMiB", "cpus", "pids", "homeMiB"] as const;

function wholeIn(raw: string, range: readonly [number, number]): number | "bad" {
  const n = /^\d+$/.test(raw.trim()) ? Number(raw) : Number.NaN;
  return n >= range[0] && n <= range[1] ? n : "bad";
}

function capOf(env: NodeJS.ProcessEnv, cap: keyof BoxCaps): Result<number> {
  const raw = settingOf(env, KEYS[cap]);
  const n = raw === undefined ? DEFAULT_BOX_CAPS[cap] : wholeIn(raw, BOX_CAP_RANGES[cap]);
  const [least, most] = BOX_CAP_RANGES[cap];
  return n !== "bad"
    ? { kind: "ok", value: n }
    : {
        kind: "failed",
        reason: `${settingName(KEYS[cap])} must be a whole number from ${least} to ${most}, got ${JSON.stringify(raw)}`,
      };
}

export function boxCapsOf(env: NodeJS.ProcessEnv): Result<BoxCaps> {
  const caps: Partial<Record<keyof BoxCaps, number>> = {};
  for (const cap of NAMES) {
    const read = capOf(env, cap);
    if (read.kind === "failed") {
      return read;
    }
    caps[cap] = read.value;
  }
  return { kind: "ok", value: { ...DEFAULT_BOX_CAPS, ...caps } };
}
