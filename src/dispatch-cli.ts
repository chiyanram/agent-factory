// dispatch-cli — `agent-factory dispatch <project>`: the orchestrator loop, or one pass with --once, and the setup of
// each pass on this host: the settings, the notifier, the spec store and the steps a pass runs (the box plan, the
// plugins, the engine's process, quarantine and infraExit, and the writer, ready, review, verify and design steps). board,
// handoff and waiting read a dry pass from the same setup. egress reads the same box plan, because its live checks run
// in the box a pass starts.
//
// A human's command starts dispatch, never cron or launchd; a dry run is one pass, because it acts on nothing. The
// loop, and only the loop, removes what a dead run left when it starts (core/dispatch/sweep.ts). It refuses to start
// while the coordinator's wall is missing or loose, and, when coordinator.user names the coordinator's OS user, while
// that user can write the approvals (approval-reach.ts).

import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { DEFAULT_CLAIM_LABEL } from "./core/poll.js";
import type { Forge } from "./core/forge/types.js";
import type { Result } from "./core/forge/api.js";
import { boxCapsOf, hostDocker, srtBox, vmBox } from "./core/box/index.js";
import { locatePrograms } from "./core/box/srt-programs.js";
import { locateToolchains } from "./core/box/srt-toolchains.js";
import { othersOnHost } from "./core/box/people.js";
import { guardApprovals, guardRefusal, type Guard } from "./core/approval-reach.js";
import { openEgress } from "./core/egress/index.js";
import { STEPS_TODAY, type Steps } from "./core/dispatch/steps.js";
import type { Gate } from "./core/dispatch/table.js";
import { DEFAULT_CI_WAIT_MINUTES } from "./core/dispatch/ci-wait.js";
import { boxPlan, type PlanRead } from "./core/ready/plan.js";
import type { Identity } from "./core/identity.js";
import { writerSetup } from "./core/writer/setup.js";
import { hostPush } from "./core/push.js";
import { writerStep } from "./core/writer/step.js";
import { hashesOf, runPlugins, type PluginHash } from "./core/process/use.js";
import { ENGINE_PROCESS, type Process } from "./core/process/read.js";
import type { LaneProps } from "./core/lane.js";
import { readQuarantine, type Quarantined } from "./core/process/quarantine.js";
import { readInfraExit } from "./core/process/infra-exit.js";
import { readyPrograms, readyStep, verifyStep, type BoxPlan } from "./core/ready/steps.js";
import { passRefresh } from "./core/ready/fill.js";
import { designSteps } from "./core/design/step.js";
import { designSetup } from "./core/design/settings.js";
import { openAgentCli } from "./core/agent/index.js";
import { readWaiver } from "./core/waiver.js";
import { settingName, settingOf } from "./core/settings/machine.js";
import { openProjectForge } from "./core/forge/index.js";
import { checkedSetup } from "./core/origin.js";
import type { SpecStore } from "./core/spec.js";
import { issuesFrom, specStoreOf } from "./core/spec-store.js";
import { runHoursEnd } from "./core/dispatch/schedule.js";
import { tick, type TickSetup } from "./core/dispatch/tick.js";
import { orchestratorLoop } from "./core/dispatch/orchestrator-loop.js";
import { sleeper } from "./core/dispatch/wake.js";
import { orphanRunners, sweepAtStart } from "./core/dispatch/sweep.js";
import { DEFAULT_POLL_MINUTES } from "./core/dispatch/last-poll.js";
import { capsOf, type Caps } from "./core/dispatch/caps.js";
import { dryNotify, NO_NOTIFY, notifyPluginOf, pluginNotify, webhookSecrets, type Notify } from "./core/notify.js";
import type { MachineId } from "./core/settings/keys.js";
import { pluginSetup } from "./plugin-cli.js";
import { checkWall } from "./coordinator-cli.js";
import { reviewStepFor } from "./review-cli.js";
import { BUNDLED_DISCORD, factoryHome, type Io, packageDir, placesOf, resolvedRun, tokenStore } from "./cli-common.js";

type Planned = {
  readonly gate: Gate;
  readonly readyPrograms?: readonly string[];
  readonly steps: Steps;
  readonly plugins: readonly PluginHash[];
  readonly lanes: readonly LaneProps[];
  readonly quarantine: readonly Quarantined[];
  readonly infraExit: readonly number[];
  readonly cache?: () => Promise<void>;
};

export type Project = { readonly forge: Forge; readonly identity: Identity };

export async function hostBoxPlan(io: Io, home: string, project: string): Promise<PlanRead> {
  const docker = hostDocker(io.env, io.system.run);
  const caps = boxCapsOf(io.env);
  if (caps.kind === "failed") {
    return caps;
  }
  return boxPlan({
    env: io.env,
    home,
    project,
    boxesFor: (image) => [
      vmBox({ docker, image: image.ref, owner: { uid: io.system.uid, gid: io.system.gid }, caps: caps.value }),
    ],
    openEgress: (o) => openEgress({ ...o, dir: join(home, "egress"), docker }),
    srtFor: async (egress) =>
      srtBox({
        run: io.system.run,
        bin: "srt",
        env: io.env,
        host: {
          platform: io.system.platform,
          home: homedir(),
          factoryHome: home,
          programs: await locatePrograms({
            env: io.env,
            home: homedir(),
            cli: openAgentCli({ env: io.env }).writer.bin("srt"),
            execPath: process.execPath,
            packageDir: packageDir(),
          }),
          toolchains: await locateToolchains({ env: io.env, home: homedir(), factoryHome: home }),
          others: await othersOnHost(io.system.uid),
        },
        egress,
        caName: settingName("egress.caCerts"),
        runsDir: join(home, "srt-runs"),
        caps: caps.value,
      }),
  });
}

async function processAndQuarantine(
  home: string,
  project: string,
): Promise<Result<Process & { readonly quarantine: readonly Quarantined[]; readonly infraExit: readonly number[] }>> {
  const quarantine = await readQuarantine({ home, project, now: Date.now() });
  const infraExit = await readInfraExit({ home, project });
  if (quarantine.kind === "failed") {
    return quarantine;
  }
  return infraExit.kind === "ok"
    ? { kind: "ok", value: { ...ENGINE_PROCESS, quarantine: quarantine.value, infraExit: infraExit.value } }
    : infraExit;
}

export async function stepsFor(io: Io, opened: Project, home: string, project: string): Promise<Result<Planned>> {
  const { forge, identity } = opened;
  const planned = await hostBoxPlan(io, home, project);
  if (planned.kind === "failed") {
    return planned;
  }
  const { gate, plan } = planned.value;
  const used = await runPlugins({ home, project, env: io.env });
  if (used.kind === "failed") {
    return used;
  }
  io.err(used.value.warnings.map((w) => `warning: ${w}\n`).join(""));
  const own = await processAndQuarantine(home, project);
  if (own.kind === "failed") {
    return own;
  }
  const label = settingOf(io.env, "claimLabel") ?? DEFAULT_CLAIM_LABEL;
  const writer = await writerSetup({
    env: io.env,
    home,
    project,
    label,
    plan,
    forge,
    identity,
    store: tokenStore(io, home),
    pusher: hostPush,
    plugins: used.value.plugins,
    lanes: own.value.lanes,
  });
  const steps: Steps = {
    ...STEPS_TODAY,
    writer: writerStep(writer),
    ready: readyStep(plan, forge, async (ticket) => {
      const stored = await readWaiver({ home, project, ticket });
      if (stored.kind === "refused") {
        return { kind: "failed", reason: stored.reason };
      }
      return { kind: "ok", value: stored.kind === "record" ? stored.record.head : "none" };
    }),
    review: await reviewStepFor(io.env, forge, project, used.value.plugins),
    verify: verifyStep(plan, forge),
    ...designSteps(designSetup({ env: io.env, forge, home, project })),
  };
  return {
    kind: "ok",
    value: {
      gate,
      steps,
      plugins: hashesOf(used.value.plugins),
      lanes: own.value.lanes,
      quarantine: own.value.quarantine,
      infraExit: own.value.infraExit,
      ...programsOf(plan),
      ...cacheOf({ io, plan, forge, home, project }),
    },
  };
}

function cacheOf(input: {
  readonly io: Io;
  readonly plan: BoxPlan;
  readonly forge: Forge;
  readonly home: string;
  readonly project: string;
}): { readonly cache?: () => Promise<void> } {
  const { plan, forge } = input;
  const refresh =
    plan.kind === "ready"
      ? passRefresh({
          home: input.home,
          project: input.project,
          setup: plan.setup,
          timeoutSeconds: plan.project.ready.timeoutSeconds,
          defaultBranch: () => forge.defaultBranch(),
          log: (line) => input.io.out(`${line}\n`),
          now: Date.now,
        })
      : undefined;
  return refresh === undefined ? {} : { cache: refresh };
}

function programsOf(plan: BoxPlan): { readonly readyPrograms?: readonly string[] } {
  const programs = readyPrograms(plan);
  return programs === undefined ? {} : { readyPrograms: programs };
}

function minutesOf(env: NodeJS.ProcessEnv, id: MachineId, fallback: number): number | "bad" {
  const raw = settingOf(env, id) ?? String(fallback);
  return /^[1-9]\d{0,5}$/.test(raw) ? Number(raw) : "bad";
}

type DispatchSettings = PassSettings | { readonly kind: "refused"; readonly reason: string };

export function dispatchSettings(env: NodeJS.ProcessEnv): DispatchSettings {
  const home = factoryHome(env);
  const quiet = minutesOf(env, "quietMinutes", 30);
  const every = minutesOf(env, "poll.minutes", DEFAULT_POLL_MINUTES);
  if (home.kind === "refused") {
    return home;
  }
  if (every === "bad") {
    return { kind: "refused", reason: `${settingName("poll.minutes")} must be a whole number of minutes` };
  }
  const caps = capsOf(env);
  if (caps.kind === "failed") {
    return { kind: "refused", reason: caps.reason };
  }
  return quiet === "bad"
    ? { kind: "refused", reason: `${settingName("quietMinutes")} must be a whole number of minutes` }
    : withCiWait(env, { home: home.path, quiet, poll: every, caps: caps.value });
}

function withCiWait(env: NodeJS.ProcessEnv, settings: Omit<PassSettings, "ciWait">): DispatchSettings {
  const ciWait = minutesOf(env, "ciWaitMinutes", DEFAULT_CI_WAIT_MINUTES);
  return ciWait === "bad"
    ? { kind: "refused", reason: `${settingName("ciWaitMinutes")} must be a whole number of minutes` }
    : { ...settings, ciWait };
}

type PassSettings = {
  readonly home: string;
  readonly quiet: number;
  readonly poll: number;
  readonly ciWait: number;
  readonly caps: Caps;
};

async function passSetup(
  project: string,
  dryRun: boolean,
  io: Io,
  settings: PassSettings,
  opened: Project,
): Promise<Result<TickSetup>> {
  const { forge } = opened;
  const planned = await stepsFor(io, opened, settings.home, project);
  if (planned.kind === "failed") {
    return planned;
  }
  const around = await aroundPass(io, settings.home, project, forge);
  if (around.kind === "failed") {
    return around;
  }
  return {
    kind: "ok",
    value: {
      home: settings.home,
      project,
      forge,
      label: settingOf(io.env, "claimLabel") ?? DEFAULT_CLAIM_LABEL,
      ...planned.value,
      now: () => Date.now(),
      quietMinutes: settings.quiet,
      ciWaitMinutes: settings.ciWait,
      pollMinutes: settings.poll,
      caps: settings.caps,
      repo: settingOf(io.env, "gitHostProject") ?? "",
      ...cloneOf(io.env),
      dryRun,
      log: (line) => io.out(`${line}\n`),
      ...around.value,
    },
  };
}

function cloneOf(env: NodeJS.ProcessEnv): { readonly clone?: string } {
  const clone = settingOf(env, "clone") ?? "";
  return isAbsolute(clone) ? { clone } : {};
}

async function aroundPass(
  io: Io,
  home: string,
  project: string,
  forge: Forge,
): Promise<Result<{ readonly notify: Notify; readonly specs: SpecStore }>> {
  const notify = await notifierFor(io, home, project, forge.mark);
  const specs = specStoreOf({ env: io.env, home, open: issuesFrom(forge) });
  if (notify.kind === "failed") {
    return notify;
  }
  return specs.kind === "ok" ? { kind: "ok", value: { notify: notify.value, specs: specs.value } } : specs;
}

async function notifierFor(io: Io, home: string, project: string, mark: string): Promise<Result<Notify>> {
  const plugin = await notifyPluginOf({ home, project });
  if (plugin.kind === "failed" || plugin.value === "") {
    return plugin.kind === "failed" ? plugin : { kind: "ok", value: NO_NOTIFY };
  }
  if (settingOf(io.env, "dryRun") === "1") {
    return { kind: "ok", value: dryNotify((line) => io.err(`${line}\n`)) };
  }
  const setup = await pluginSetup(home, io.env, webhookSecrets(tokenStore(io, home), BUNDLED_DISCORD));
  return { kind: "ok", value: pluginNotify({ setup, plugin: plugin.value, project, mark }) };
}

export async function setupNow(
  project: string,
  dryRun: boolean,
  io: Io,
  settings: PassSettings,
): Promise<Result<TickSetup>> {
  const opened = await openProjectForge(
    { env: io.env, log: (line) => io.err(`${line}\n`) },
    { home: settings.home, project, plugins: await pluginSetup(settings.home, io.env) },
  );
  return opened.kind === "ok" ? passSetup(project, dryRun, io, settings, opened.value) : opened;
}

async function onePass(project: string, dryRun: boolean, io: Io, settings: PassSettings): Promise<number> {
  const setup = await checkedSetup(io.env, () => setupNow(project, dryRun, io, settings));
  const passed = setup.kind === "ok" ? await tick(setup.value) : setup;
  if (passed.kind === "failed") {
    io.err(`agent-factory dispatch: ${passed.reason}\n`);
    return 1;
  }
  const closed = runHoursEnd({ project, caps: settings.caps }, passed.value);
  if (closed !== "none") {
    io.err(`agent-factory dispatch: ${closed}\n`);
  }
  return passed.value.some((r) => r.result.kind === "failed") ? 2 : 0;
}

async function dispatchReady(io: Io): Promise<DispatchSettings> {
  const settings = dispatchSettings(io.env);
  if ("kind" in settings) {
    return settings;
  }
  const reached = await approvalsRefusal(io, settings.home);
  if (reached !== "") {
    return { kind: "refused", reason: `refused: ${reached}` };
  }
  const places = placesOf(io);
  const wall = places.kind === "ok" ? await checkWall(places.value) : places;
  return wall.kind === "failed" ? { kind: "refused", reason: `refused: ${wall.reason}` } : settings;
}

export async function approvalsGuard(io: Io, home: string): Promise<Guard> {
  return guardApprovals({ home, name: settingOf(io.env, "coordinator.user"), run: io.system.run, env: io.env });
}

async function approvalsRefusal(io: Io, home: string): Promise<string> {
  return guardRefusal(await approvalsGuard(io, home));
}

type DispatchArgs = {
  readonly positionals: readonly string[];
  readonly once: boolean;
  readonly dryRun: boolean;
  readonly service: boolean;
  readonly io: Io;
};

type How = "loop" | "service" | "once" | "dry-run";

const HOWS: Readonly<Record<string, How>> = {
  "": "loop",
  once: "once",
  "dry-run": "dry-run",
  "once dry-run": "dry-run",
  service: "service",
};

function howOf(args: Pick<DispatchArgs, "once" | "dryRun" | "service">): How | undefined {
  const flags = [args.service ? "service" : "", args.once ? "once" : "", args.dryRun ? "dry-run" : ""];
  return HOWS[flags.filter((f) => f !== "").join(" ")];
}

export async function dispatchCommand(args: DispatchArgs): Promise<number> {
  const { positionals, io } = args;
  const [project] = positionals;
  const how = howOf(args);
  if (project === undefined || positionals.length !== 1 || how === undefined) {
    io.err("usage: agent-factory dispatch <project> [--once] [--dry-run] | dispatch <project> --service\n");
    return 64;
  }
  return resolvedRun("dispatch", project, io, (resolved) => dispatchResolved(project, how, resolved));
}

async function dispatchResolved(project: string, how: How, io: Io): Promise<number> {
  const settings = await dispatchReady(io);
  if ("kind" in settings) {
    io.err(`agent-factory dispatch: ${settings.reason}\n`);
    return 1;
  }
  return how === "once" || how === "dry-run"
    ? onePass(project, how === "dry-run", io, settings)
    : loopPasses(project, how === "service", io, settings);
}

const timer = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function sweepOf(io: Io, home: string): () => Promise<void> {
  const log = (line: string): void => io.out(`${line}\n`);
  const boxes = orphanRunners({ env: io.env, docker: hostDocker(io.env, io.system.run), log });
  return () => sweepAtStart({ home, boxes, log });
}

async function loopPasses(project: string, service: boolean, io: Io, settings: PassSettings): Promise<number> {
  const where = { home: settings.home, project };
  const ended = await orchestratorLoop({
    ...where,
    pollMinutes: settings.poll,
    service,
    setup: () => checkedSetup(io.env, () => setupNow(project, false, io, settings)),
    sweep: sweepOf(io, settings.home),
    sleep: sleeper({ ...where, service, timer }),
    log: (line) => io.out(`${line}\n`),
    now: Date.now,
  });
  if (ended.kind === "failed") {
    io.err(`agent-factory dispatch: ${ended.reason}\n`);
    return 1;
  }
  return ended.value.failedActions ? 2 : 0;
}
