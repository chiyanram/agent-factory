// cache-cli — `agent-factory box cache <project>`: the setup step that fills the project's dependency cache by hand
// (ready/fill.ts, ADR-0034). It fills whatever the key says, since a person asked for it, and the pass fills again on
// its own only when the key changes.
//
// It holds the project's pass lock while it fills, as `egress check` does: the fill starts the project's proxy and a
// box, and a pass that comes meanwhile finds the lock busy. Needs what a dispatch pass needs (FACTORY_BOX=vm,
// box.json, egress.allow, FACTORY_REPO) and the project file's "cache" section.

import { readCacheConfig, type CacheConfig } from "./core/box/cache.js";
import { lock } from "./core/dispatch/pass-lock.js";
import type { Forge } from "./core/forge/types.js";
import type { Result } from "./core/forge/api.js";
import { refreshCache, refreshedLine, type Refreshed } from "./core/ready/fill.js";
import type { PlanRead } from "./core/ready/plan.js";

export const CACHE_HELP = `  box cache <project>          fill the project's dependency cache (ADR-0034): a box on the project's egress proxy
                               runs the project file's cache.warm commands on the default branch and saves its
                               cache.images, into <home>/projects/<project>/cache/; every later run reads it
                               read-only. A pass fills it again when its key changes. Holds the project's pass lock
`;

export type CacheHost = {
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly plan: () => Promise<PlanRead>;
  readonly gitHost: () => Promise<Result<Forge>>;
  readonly now: () => number;
};

export type CacheDeps = {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
};

type FillInput = Parameters<typeof refreshCache>[0];
type VmPlan = Pick<FillInput, "setup" | "root" | "timeoutSeconds">;

function vmPlanOf(project: string, read: PlanRead): Result<VmPlan> {
  const plan = read.kind === "ok" ? read.value.plan : { kind: "unavailable" as const, reason: read.reason };
  if (plan.kind !== "ready") {
    return { kind: "failed", reason: `no runner for ${project}: ${plan.reason}` };
  }
  const root = plan.setup.cache;
  return root === undefined
    ? { kind: "failed", reason: `only the vm runner keeps a dependency cache; ${project} runs on another` }
    : { kind: "ok", value: { setup: plan.setup, root, timeoutSeconds: plan.project.ready.timeoutSeconds } };
}

async function configOf(project: string, host: CacheHost): Promise<Result<CacheConfig>> {
  const config = await readCacheConfig({ home: host.home, project, env: host.env });
  return config.kind === "none" ? { kind: "failed", reason: `the project file has no "cache" section` } : config;
}

async function baseOf(host: CacheHost): Promise<Result<string>> {
  const gitHost = await host.gitHost();
  return gitHost.kind === "ok" ? gitHost.value.defaultBranch() : gitHost;
}

async function ready(project: string, host: CacheHost): Promise<Result<FillInput>> {
  const vm = vmPlanOf(project, await host.plan());
  if (vm.kind === "failed") {
    return vm;
  }
  const config = await configOf(project, host);
  if (config.kind === "failed") {
    return config;
  }
  const base = await baseOf(host);
  return base.kind === "ok"
    ? { kind: "ok", value: { ...vm.value, home: host.home, config: config.value, base: base.value, now: host.now } }
    : base;
}

async function filled(project: string, host: CacheHost): Promise<Result<Refreshed>> {
  const input = await ready(project, host);
  return input.kind === "ok" ? refreshCache(input.value, true) : input;
}

export async function cacheCommand(project: string, host: CacheHost, deps: CacheDeps): Promise<number> {
  const held = await lock({ home: host.home, project });
  if (held.kind === "busy") {
    deps.err(`agent-factory box cache: ${held.reason}; fill the cache when it ends\n`);
    return 1;
  }
  try {
    deps.err("filling the cache in a box; the first fill downloads every dependency and takes some minutes\n");
    const done = await filled(project, host);
    if (done.kind === "failed") {
      deps.err(`agent-factory box cache: ${done.reason}\n`);
      return 1;
    }
    deps.out(`${refreshedLine(project, done.value)}\n`);
    return 0;
  } finally {
    await held.release();
  }
}
