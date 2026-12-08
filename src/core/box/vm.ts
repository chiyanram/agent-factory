// vm — the vm box (#113): a Box over the docker CLI on the VM, one container per run, under Sysbox. vm-plan.ts decides
// every argument and reads every answer; this file only runs docker and keeps the boxes it started. Nothing here
// throws.
//
// A box this Box did not start, or has stopped, gets no docker call: a run or a copy is refused, and a stop has nothing
// to do. So a stale session never runs a command in, or removes, someone else's container. Every box starts under the
// caps it was given, the defaults when none (limits.ts), and a command that did not exit 0 is checked against docker's
// own OOM kill flag. Every box carries its spec's project and ticket and a run id as labels (vm-plan.ts): the run id
// is this process's lock token, so orphans.ts can tell a box whose run died from one whose run is still going.

import { randomUUID } from "node:crypto";
import type { Call, Exit, Runner } from "../forge/api.js";
import { tokenOf } from "../lock.js";
import {
  cleanExit,
  type Box,
  type BoxSpec,
  type Command,
  type Copy,
  type Done,
  type Probe,
  type Ran,
  type Session,
  type Started,
} from "./types.js";
import { DEFAULT_BOX_CAPS, type BoxCaps } from "./limits.js";
import {
  checkSpec,
  execArgs,
  imageArgs,
  insideWorktree,
  oomArgs,
  readOom,
  readProbe,
  readRan,
  readRemoved,
  removeArgs,
  runArgs,
  RUNTIMES_ARGS,
  setupArgs,
  WORKDIR,
  type Owner,
} from "./vm-plan.js";

export type Docker = { readonly run: Runner; readonly bin: string; readonly env: NodeJS.ProcessEnv };

export type VmBoxSetup = {
  readonly docker: Docker;
  readonly image: string;
  readonly owner: Owner;
  readonly caps?: BoxCaps;
  readonly newName?: () => string;
  readonly runId?: () => Promise<string>;
  readonly now?: () => number;
};

type Failed = { readonly kind: "failed"; readonly reason: string };

type Output = Pick<Call, "watch" | "keep">;

function outputOf(command: Command): Output {
  return {
    ...(command.watch === undefined ? {} : { watch: command.watch }),
    ...(command.keep === undefined ? {} : { keep: command.keep }),
  };
}

export function vmBox(setup: VmBoxSetup): Box {
  const { docker, owner } = setup;
  const caps = setup.caps ?? DEFAULT_BOX_CAPS;
  const newName = setup.newName ?? (() => `factory-box-${randomUUID()}`);
  const now = setup.now ?? Date.now;
  const runId = setup.runId ?? (() => tokenOf());
  const live = new Map<string, BoxSpec>();

  const call = (
    args: readonly string[],
    env: NodeJS.ProcessEnv = docker.env,
    stdin = "",
    output: Output = {},
  ): Promise<Exit> => docker.run({ bin: docker.bin, args, stdin, env, ...output });

  const step = async (args: readonly string[]): Promise<Done> => {
    const exit = await call(args);
    return exit.code === 0
      ? { kind: "ok" }
      : { kind: "failed", reason: `docker ${args.slice(0, 2).join(" ")}: ${exit.stderr.trim()}` };
  };

  const remove = async (name: string): Promise<Done> => {
    live.delete(name);
    const removed = readRemoved(await call(removeArgs(name)));
    return removed.kind === "ok" ? removed : { kind: "failed", reason: removed.reason };
  };

  const prepare = async (name: string, spec: BoxSpec): Promise<Done> => {
    for (const args of setupArgs(name, owner, spec.cache)) {
      const done = await step(args);
      if (done.kind === "failed") {
        await remove(name);
        return done;
      }
    }
    return { kind: "ok" };
  };

  const oomChecked = async (name: string, ran: Ran): Promise<Ran> =>
    cleanExit(ran) || !readOom(await call(oomArgs(name))) ? ran : { kind: "oomKilled" };

  const unknown = (session: Session): Failed => ({
    kind: "failed",
    reason: `box ${session.id} is not running in this vm box`,
  });

  const copy = async (c: Copy, args: (inBox: string) => readonly string[]): Promise<Done> => {
    if (!live.has(c.session.id)) {
      return unknown(c.session);
    }
    return insideWorktree(c.box)
      ? step(args(`${c.session.id}:${WORKDIR}/${c.box}`))
      : { kind: "failed", reason: `box path ${JSON.stringify(c.box)} is not inside the worktree` };
  };

  return {
    place: "vm",

    probe: async (): Promise<Probe> =>
      readProbe({
        owner,
        runtimes: await call(RUNTIMES_ARGS),
        image: await call(imageArgs(setup.image)),
        ref: setup.image,
      }),

    start: async (spec): Promise<Started> => {
      const checked = checkSpec(spec);
      if (checked.kind === "refused") {
        return { kind: "failed", reason: checked.reason };
      }
      const name = newName();
      const ran = await step(runArgs({ name, spec: checked.spec, caps, run: await runId() }));
      const ready = ran.kind === "ok" ? await prepare(name, spec) : ran;
      if (ready.kind === "failed") {
        return ready;
      }
      live.set(name, spec);
      return { kind: "started", session: { id: name, place: "vm" } };
    },

    run: async ({ session, command }): Promise<Ran> => {
      const spec = live.get(session.id);
      if (spec === undefined) {
        return unknown(session);
      }
      const began = now();
      const exit = await call(
        execArgs({ name: session.id, command, envNames: Object.keys(spec.env) }),
        { ...docker.env, ...spec.env },
        command.stdin.kind === "text" ? command.stdin.text : "",
        outputOf(command),
      );
      const ran = readRan({ exit, timeoutSeconds: command.timeoutSeconds, elapsedSeconds: (now() - began) / 1000 });
      return oomChecked(session.id, ran);
    },

    copyIn: (c) => copy(c, (inBox) => ["cp", "--archive", c.host, inBox]),
    copyOut: (c) => copy(c, (inBox) => ["cp", inBox, c.host]),

    stop: async (session): Promise<Done> => (live.has(session.id) ? remove(session.id) : { kind: "ok" }),
  };
}
