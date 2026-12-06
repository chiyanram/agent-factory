// host-check — the host lines of `agent-factory setup status` (ADR-0032 V3): what a host needs before the orchestrator
// runs on it unattended, each a line and whether it holds. A failed line makes setup status exit 1.
//
//   node             the Node the package's engines field asks for
//   user services    on Linux, systemctl --user answers for this user: the service units and the srt runner's caps run
//                    under the user's own service manager
//   vm runner        docker answers and has the sysbox-runc runtime; the runner never runs --privileged
//   srt runner       on Linux, no other person has an account on the host (box/people.ts)
//   approvals        when coordinator.user is set, that OS user cannot write them (approval-reach.ts); unset, the line
//                    says nothing checks it and fails nothing, as on a laptop where one person runs everything
//
// Every program call goes through the Runner, so a test runs none.

import type { Result, Runner } from "./forge/api.js";
import type { BoxChoice } from "./box/index.js";
import { RUNTIME, RUNTIMES_ARGS } from "./box/vm-plan.js";
import { sharedHost } from "./box/people.js";
import type { Guard } from "./approval-reach.js";

export type HostCheck = { readonly line: string; readonly ok: boolean };

export type HostProbe = {
  readonly platform: NodeJS.Platform;
  readonly uid: number;
  readonly node: string;
  readonly engines: string;
  readonly box: BoxChoice;
  readonly docker: string;
  readonly env: NodeJS.ProcessEnv;
  readonly run: Runner;
  readonly others: () => Promise<Result<readonly string[]>>;
  readonly approvals: () => Promise<Guard>;
};

function major(version: string): number {
  return Number(/^v?(\d+)/.exec(version)?.[1] ?? Number.NaN);
}

function nodeCheck(p: HostProbe): HostCheck {
  const wanted = major(/\d+/.exec(p.engines)?.[0] ?? "");
  return major(p.node) >= wanted
    ? { line: `node: ${p.node}`, ok: true }
    : {
        line: `node: ${p.node}, but agent-factory needs ${p.engines}; install Node ${wanted} for this OS user`,
        ok: false,
      };
}

async function userServices(p: HostProbe): Promise<readonly HostCheck[]> {
  if (p.platform !== "linux") {
    return [];
  }
  const exit = await p.run({ bin: "systemctl", args: ["--user", "show-environment"], stdin: "", env: p.env });
  const said = exit.stderr.trim() === "" ? `exit ${exit.code}` : exit.stderr.trim();
  return [
    exit.code === 0
      ? { line: "user services: systemctl --user answers for this user", ok: true }
      : {
          line: `user services: systemctl --user does not answer for this user (${said}): the services and the srt runner's caps run under it; turn lingering on (sudo loginctl enable-linger ${p.uid}) and set XDG_RUNTIME_DIR=/run/user/${p.uid}`,
          ok: false,
        },
  ];
}

async function vmCheck(p: HostProbe): Promise<HostCheck> {
  const exit = await p.run({ bin: p.docker, args: RUNTIMES_ARGS, stdin: "", env: p.env });
  if (exit.code !== 0) {
    return { line: `vm runner: docker does not answer: ${exit.stderr.trim()}`, ok: false };
  }
  return exit.stdout.split("\n").includes(RUNTIME)
    ? { line: `vm runner: docker has the ${RUNTIME} runtime`, ok: true }
    : {
        line: `vm runner: docker has no ${RUNTIME} runtime; install Sysbox on this host, since the runner never runs --privileged`,
        ok: false,
      };
}

async function srtCheck(p: HostProbe): Promise<readonly HostCheck[]> {
  if (p.platform !== "linux") {
    return [];
  }
  const others = await p.others();
  if (others.kind === "failed") {
    return [{ line: `srt runner: ${others.reason}`, ok: false }];
  }
  const shared = sharedHost(others.value);
  return [
    shared === ""
      ? { line: "srt runner: no other person has an account on this host", ok: true }
      : { line: `srt runner: ${shared}`, ok: false },
  ];
}

async function runnerChecks(p: HostProbe): Promise<readonly HostCheck[]> {
  if (p.box.kind !== "chosen") {
    return [];
  }
  return p.box.place === "vm" ? [await vmCheck(p)] : srtCheck(p);
}

function guardCheck(guard: Guard): HostCheck {
  switch (guard.kind) {
    case "unset":
      return {
        line: "approvals: coordinator.user is not set, so nothing checks that the coordinator's OS user cannot write them",
        ok: true,
      };
    case "clear":
      return { line: `approvals: out of reach of the coordinator's OS user ${guard.name}`, ok: true };
    case "reached":
      return {
        line: `approvals: the coordinator's OS user ${guard.name} can write them: ${guard.problems.join("; ")}`,
        ok: false,
      };
    case "failed":
      return { line: `approvals: ${guard.reason}`, ok: false };
  }
}

export async function hostChecks(p: HostProbe): Promise<readonly HostCheck[]> {
  return [nodeCheck(p), ...(await userServices(p)), ...(await runnerChecks(p)), guardCheck(await p.approvals())];
}
