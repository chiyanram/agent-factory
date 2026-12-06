// srt-scope — the pure half of the srt runner's caps on Linux: each srt command runs inside a transient systemd user
// scope, a cgroup of its own, with the box caps (limits.ts) as the scope's properties. srt.ts runs it. Nothing here
// touches a process. macOS has no cgroup, so there srt runs as it is, with no cap.
//
//   systemd-run --user --scope   the command runs in this process's place, in a new scope unit under the user's
//                                manager, so the cgroup holds srt, the sandboxed agent and all they start
//   MemoryMax MemorySwapMax      the memory and swap caps; past MemoryMax the kernel kills a process in the scope
//   CPUQuota TasksMax            the CPUs, as a share of one CPU, and the processes and threads
//   OOMPolicy=stop               an OOM kill stops the whole scope and leaves it failed with Result oom-kill, which
//                                `systemctl --user show` reads after the command; reset-failed then clears it
//   --unit=<runner>-<n>          one name per command, so the result read is this command's
//   env -u                       systemd-run needs the user bus (XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS); env drops
//                                both again, so srt gets the same variables as without the scope
// https://www.freedesktop.org/software/systemd/man/latest/systemd-run.html
// https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html
// https://www.freedesktop.org/software/systemd/man/latest/systemd.scope.html
//
// The probe makes one scope with a memory cap around `true`, so a host with no user manager or no memory controller
// is refused before a run, never run uncapped.

import type { Exit } from "../forge/api.js";
import type { BoxCaps } from "./limits.js";
import type { Probe } from "./types.js";

export const SCOPE_BIN = "systemd-run";
export const SYSTEMCTL_BIN = "systemctl";
export const BUS_NAMES = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"] as const;

export function scoped(platform: NodeJS.Platform): boolean {
  return platform === "linux";
}

export function busEnv(host: NodeJS.ProcessEnv): Readonly<Record<string, string>> {
  return Object.fromEntries(
    BUS_NAMES.flatMap((n) => {
      const value = host[n];
      return value === undefined ? [] : [[n, value] as const];
    }),
  );
}

export function ctlEnv(host: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...(host.PATH === undefined ? {} : { PATH: host.PATH }), ...busEnv(host) };
}

function memoryArgs(caps: BoxCaps): readonly string[] {
  return ["-p", `MemoryMax=${caps.memoryMiB}M`];
}

export function scopeArgs(input: {
  readonly unit: string;
  readonly caps: BoxCaps;
  readonly bin: string;
  readonly args: readonly string[];
}): readonly string[] {
  const { unit, caps } = input;
  return [
    "--user",
    "--scope",
    "--quiet",
    `--unit=${unit}`,
    ...memoryArgs(caps),
    "-p",
    `MemorySwapMax=${caps.swapMiB}M`,
    "-p",
    `CPUQuota=${caps.cpus * 100}%`,
    "-p",
    `TasksMax=${caps.pids}`,
    "-p",
    "OOMPolicy=stop",
    "--",
    "env",
    ...BUS_NAMES.flatMap((n) => ["-u", n]),
    input.bin,
    ...input.args,
  ];
}

export const resultArgs = (unit: string): readonly string[] => [
  "--user",
  "show",
  "--property=Result",
  "--value",
  `${unit}.scope`,
];

export const resetArgs = (unit: string): readonly string[] => ["--user", "reset-failed", `${unit}.scope`];

export function readResult(exit: Exit): "oom" | "failed" | "clean" {
  const result = exit.code === 0 ? exit.stdout.trim() : "";
  if (result === "oom-kill") {
    return "oom";
  }
  return result === "" || result === "success" ? "clean" : "failed";
}

export const probeArgs = (caps: BoxCaps): readonly string[] => [
  "--user",
  "--scope",
  "--quiet",
  ...memoryArgs(caps),
  "--",
  "true",
];

export function readScopeProbe(exit: Exit): Probe {
  return exit.code === 0
    ? { kind: "ready" }
    : {
        kind: "missing",
        reason: `srt on Linux runs each command in a systemd user scope that caps its memory, and none can be made here: ${exit.stderr.trim()}`,
      };
}
