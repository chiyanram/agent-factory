// srt — the srt runner (#114): a Box over Anthropic's sandbox runtime on this host, one srt process per command, one
// generated policy and one private HOME per started runner. srt-plan.ts decides the policy, the arguments and how each
// answer reads; this file writes the policy, runs srt and keeps the runners it started. Nothing here throws.
//
// A started runner is a folder of its own, outside the clone: policy.json (0600, which the run cannot write) and home/
// (0700, the run's HOME); and a temp folder with a short path, /tmp/af-<6 characters> (0700, srt-plan.ts tmpEnv).
// The temp folder goes by its real path, so srt's rule and the sockets srt makes there name one folder. stop removes
// both. A command that outlives its timeout, or a stop, gets SIGTERM and then SIGKILL, sent to srt's whole process
// group, so the sandboxed agent and everything it started go with it.
//
// On Linux each command runs inside a systemd user scope with the box caps (srt-scope.ts), and a command that did not
// exit 0 is read as oomKilled when its scope ended on an OOM kill. The probe refuses a Linux host where no such scope
// can be made.
//
// **Today:** the srt runner ignores a spec's dependency cache (ADR-0034), so its runs download what they need as before;
// only the vm runner mounts it (#1057).

import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Call, Exit, Result, Runner } from "../forge/api.js";
import { attempt } from "../review/safe.js";
import {
  checkEnv,
  insideClone,
  readSrtProbe,
  RUN_TMP_PREFIX,
  RUN_TMP_ROOT,
  srtArgs,
  srtEnv,
  srtPolicy,
  tmpTooLong,
  VERSION_ARGS,
  type SrtEgress,
  type SrtHost,
} from "./srt-plan.js";
import { DEFAULT_BOX_CAPS, type BoxCaps } from "./limits.js";
import {
  busEnv,
  ctlEnv,
  probeArgs,
  readResult,
  readScopeProbe,
  resetArgs,
  resultArgs,
  SCOPE_BIN,
  scopeArgs,
  scoped,
  SYSTEMCTL_BIN,
} from "./srt-scope.js";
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
} from "./types.js";

export type SrtBoxSetup = {
  readonly run: Runner;
  readonly bin: string;
  readonly env: NodeJS.ProcessEnv;
  readonly host: SrtHost;
  readonly egress: SrtEgress;
  readonly caName: string;
  readonly runsDir: string;
  readonly caps?: BoxCaps;
  readonly newName?: () => string;
  readonly tmpRoot?: string;
};

type Failed = { readonly kind: "failed"; readonly reason: string };

type Live = {
  readonly spec: BoxSpec;
  readonly dir: string;
  readonly tmp: string;
  readonly policy: string;
  readonly env: Readonly<Record<string, string>>;
  readonly running: Set<AbortController>;
  ran: number;
};

type Output = Pick<Call, "watch" | "keep">;

function outputOf(command: Command): Output {
  return {
    ...(command.watch === undefined ? {} : { watch: command.watch }),
    ...(command.keep === undefined ? {} : { keep: command.keep }),
  };
}

async function timed(exit: Promise<Exit>, stop: AbortController, seconds: number): Promise<Ran> {
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    stop.abort();
  }, seconds * 1000);
  timer.unref();
  const ended = await exit;
  clearTimeout(timer);
  return late
    ? { kind: "timedOut", seconds }
    : { kind: "exited", code: ended.code, stdout: ended.stdout, stderr: ended.stderr };
}

async function runTmp(root: string): Promise<Result<string>> {
  const made = await attempt(
    async () => mkdtemp(join(await realpath(root), RUN_TMP_PREFIX)),
    `cannot make a temp folder in ${root}`,
  );
  const long = made.kind === "ok" ? tmpTooLong(made.value) : "";
  if (made.kind === "ok" && long !== "") {
    await rm(made.value, { recursive: true, force: true }).catch(() => undefined);
    return { kind: "failed", reason: long };
  }
  return made;
}

type Launch = { readonly bin: string; readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv };

export function srtBox(setup: SrtBoxSetup): Box {
  const newName = setup.newName ?? (() => `factory-srt-${randomUUID()}`);
  const live = new Map<string, Live>();
  const caps = setup.caps ?? DEFAULT_BOX_CAPS;
  const inScope = scoped(setup.host.platform);
  const ctl = (args: readonly string[]): Promise<Exit> =>
    setup.run({ bin: SYSTEMCTL_BIN, args, stdin: "", env: ctlEnv(setup.env) });

  const launch = (runner: Live, command: Command, unit: string): Launch => {
    const args = srtArgs(runner.policy, command);
    return inScope
      ? {
          bin: SCOPE_BIN,
          args: scopeArgs({ unit, caps, bin: setup.bin, args }),
          env: { ...runner.env, ...busEnv(setup.env) },
        }
      : { bin: setup.bin, args, env: runner.env };
  };

  const oomChecked = async (unit: string, ran: Ran): Promise<Ran> => {
    if (!inScope || cleanExit(ran)) {
      return ran;
    }
    const result = readResult(await ctl(resultArgs(unit)));
    if (result !== "clean") {
      await ctl(resetArgs(unit));
    }
    return result === "oom" ? { kind: "oomKilled" } : ran;
  };

  const scopeProbe = async (version: Probe): Promise<Probe> =>
    version.kind === "ready" && inScope
      ? readScopeProbe(await setup.run({ bin: SCOPE_BIN, args: probeArgs(caps), stdin: "", env: ctlEnv(setup.env) }))
      : version;

  const unknown = (session: Session): Failed => ({
    kind: "failed",
    reason: `runner ${session.id} is not running in this srt runner`,
  });

  const prepare = async (name: string, spec: BoxSpec): Promise<Live | Failed> => {
    const dir = join(setup.runsDir, name);
    const home = join(dir, "home");
    const policy = join(dir, "policy.json");
    const tmp = await runTmp(setup.tmpRoot ?? RUN_TMP_ROOT);
    if (tmp.kind === "failed") {
      return tmp;
    }
    const text = `${JSON.stringify(
      srtPolicy({
        host: setup.host,
        egress: setup.egress,
        run: { worktree: spec.worktree, readOnly: spec.readOnly, home, tmp: tmp.value },
      }),
      null,
      2,
    )}\n`;
    const made = await attempt(async () => {
      await mkdir(home, { recursive: true, mode: 0o700 });
      await writeFile(policy, text, { mode: 0o600 });
    }, `cannot prepare the srt runner in ${dir}`);
    if (made.kind === "failed") {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      await rm(tmp.value, { recursive: true, force: true }).catch(() => undefined);
      return made;
    }
    const env = srtEnv({
      host: setup.env,
      home,
      tmp: tmp.value,
      ca: { name: setup.caName, file: setup.egress.caCerts },
      spec: spec.env,
    });
    return { spec, dir, tmp: tmp.value, policy, env, running: new Set(), ran: 0 };
  };

  const remove = async (name: string, runner: Live): Promise<Done> => {
    for (const stop of runner.running) {
      stop.abort();
    }
    live.delete(name);
    const removed = await attempt(async () => {
      await rm(runner.dir, { recursive: true, force: true });
      await rm(runner.tmp, { recursive: true, force: true });
    }, `cannot remove ${runner.dir}`);
    return removed.kind === "ok" ? { kind: "ok" } : removed;
  };

  const copy = async (c: Copy, from: (inClone: string) => readonly [string, string]): Promise<Done> => {
    const runner = live.get(c.session.id);
    if (runner === undefined) {
      return unknown(c.session);
    }
    if (!insideClone(c.box)) {
      return { kind: "failed", reason: `runner path ${JSON.stringify(c.box)} is not inside the worktree` };
    }
    const [src, dst] = from(join(runner.spec.worktree, c.box));
    const done = await attempt(() => cp(src, dst, { recursive: true, verbatimSymlinks: true }), `cannot copy ${src}`);
    return done.kind === "ok" ? { kind: "ok" } : done;
  };

  return {
    place: "srt",

    probe: async (): Promise<Probe> =>
      scopeProbe(
        readSrtProbe({
          platform: setup.host.platform,
          programs: setup.host.programs,
          refused: setup.host.toolchains.refused,
          others: setup.host.others,
          version: await setup.run({ bin: setup.bin, args: VERSION_ARGS, stdin: "", env: setup.env }),
        }),
      ),

    start: async (spec) => {
      if (!spec.worktree.startsWith("/")) {
        return { kind: "failed", reason: `worktree ${JSON.stringify(spec.worktree)} must be an absolute path` };
      }
      const bad = spec.readOnly.find((p) => !insideClone(p));
      if (bad !== undefined) {
        return { kind: "failed", reason: `read-only path ${JSON.stringify(bad)} is not inside the worktree` };
      }
      const envProblem = checkEnv(spec.env);
      if (envProblem !== "") {
        return { kind: "failed", reason: envProblem };
      }
      const name = newName();
      const runner = await prepare(name, spec);
      if ("kind" in runner) {
        return runner;
      }
      live.set(name, runner);
      return { kind: "started", session: { id: name, place: "srt" } };
    },

    run: async ({ session, command }): Promise<Ran> => {
      const runner = live.get(session.id);
      if (runner === undefined) {
        return unknown(session);
      }
      const stop = new AbortController();
      runner.running.add(stop);
      runner.ran += 1;
      const unit = `${session.id}-${runner.ran}`;
      const exit = setup.run({
        ...launch(runner, command, unit),
        stdin: command.stdin.kind === "text" ? command.stdin.text : "",
        cwd: runner.spec.worktree,
        stop: stop.signal,
        ...outputOf(command),
      });
      const ran = await timed(exit, stop, command.timeoutSeconds);
      runner.running.delete(stop);
      return oomChecked(unit, ran);
    },

    copyIn: (c) => copy(c, (inClone) => [c.host, inClone]),
    copyOut: (c) => copy(c, (inClone) => [inClone, c.host]),

    stop: async (session): Promise<Done> => {
      const runner = live.get(session.id);
      return runner === undefined ? { kind: "ok" } : remove(session.id, runner);
    },
  };
}
