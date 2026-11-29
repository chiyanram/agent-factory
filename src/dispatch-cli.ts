// dispatch-cli — the steps a dispatch pass runs, wired on this host: the box plan, the plugins, the engine's process
// and quarantine, and the writer, ready, review, verify and design steps. egress reads the same box plan, because its
// live checks run in the box a pass starts.

import { join } from "node:path";
import { homedir } from "node:os";
import { DEFAULT_CLAIM_LABEL } from "./core/poll.js";
import type { Forge } from "./core/forge/types.js";
import type { Result } from "./core/forge/api.js";
import { hostDocker, srtBox, vmBox } from "./core/box/index.js";
import { locatePrograms } from "./core/box/srt-programs.js";
import { locateToolchains } from "./core/box/srt-toolchains.js";
import { openEgress } from "./core/egress/index.js";
import { STEPS_TODAY, type Steps } from "./core/dispatch/steps.js";
import type { Gate } from "./core/dispatch/table.js";
import { reviewStep } from "./core/review/step.js";
import { boxPlan, type PlanRead } from "./core/ready/plan.js";
import type { Identity } from "./core/identity.js";
import { writerSetup } from "./core/writer/setup.js";
import { hostPush } from "./core/push.js";
import { writerStep } from "./core/writer/step.js";
import { hashesOf, runPlugins, type PluginHash } from "./core/process/use.js";
import { ENGINE_PROCESS, type PluginDir, type Process } from "./core/process/read.js";
import type { LaneProps } from "./core/lane.js";
import { readQuarantine, type Quarantined } from "./core/process/quarantine.js";
import { readyPrograms, readyStep, verifyStep, type BoxPlan } from "./core/ready/steps.js";
import { designSteps } from "./core/design/step.js";
import { designSetup } from "./core/design/settings.js";
import { openAgentCli } from "./core/agent/index.js";
import { readWaiver } from "./core/waiver.js";
import { settingName, settingOf } from "./core/settings/machine.js";
import { type Io, packageDir, tokenStore } from "./cli-common.js";

type Planned = {
  readonly gate: Gate;
  readonly readyPrograms?: readonly string[];
  readonly steps: Steps;
  readonly plugins: readonly PluginHash[];
  readonly lanes: readonly LaneProps[];
  readonly quarantine: readonly Quarantined[];
};

export type Project = { readonly forge: Forge; readonly identity: Identity };

export function hostBoxPlan(io: Io, home: string, project: string): Promise<PlanRead> {
  const docker = hostDocker(io.env, io.system.run);
  return boxPlan({
    env: io.env,
    home,
    project,
    boxesFor: (image) => [vmBox({ docker, image: image.ref, owner: { uid: io.system.uid, gid: io.system.gid } })],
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
        },
        egress,
        caName: settingName("egress.caCerts"),
        runsDir: join(home, "srt-runs"),
      }),
  });
}

async function processAndQuarantine(
  home: string,
  project: string,
): Promise<Result<Process & { readonly quarantine: readonly Quarantined[] }>> {
  const quarantine = await readQuarantine({ home, project, now: Date.now() });
  return quarantine.kind === "ok"
    ? { kind: "ok", value: { ...ENGINE_PROCESS, quarantine: quarantine.value } }
    : quarantine;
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
      ...programsOf(plan),
    },
  };
}

function programsOf(plan: BoxPlan): { readonly readyPrograms?: readonly string[] } {
  const programs = readyPrograms(plan);
  return programs === undefined ? {} : { readyPrograms: programs };
}

export async function factoryLogin(forge: Forge): Promise<Result<string>> {
  const me = await forge.me();
  return me.kind === "ok"
    ? me
    : { kind: "failed", reason: `cannot tell which login the factory posts as: ${me.reason}` };
}

async function reviewStepFor(
  env: NodeJS.ProcessEnv,
  forge: Forge,
  project: string,
  plugins: readonly PluginDir[],
): Promise<ReturnType<typeof reviewStep>> {
  const factory = await factoryLogin(forge);
  return factory.kind === "ok"
    ? reviewStep({ env, forge, factory: factory.value, project, plugins })
    : { kind: "unavailable", reason: factory.reason };
}
