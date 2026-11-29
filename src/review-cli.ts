// review-cli — `agent-factory review <project> <number>`: one review round on a change, and the review step a dispatch
// pass runs. Both ask the forge which login the factory posts as first.
//
// review refuses an unknown factory login, because its notes are the review rounds.

import { openProject } from "./core/forge/index.js";
import type { Forge } from "./core/forge/types.js";
import type { Result } from "./core/forge/api.js";
import { plainName } from "./core/spec.js";
import { reviewRound } from "./core/review/round.js";
import type { Outcome } from "./core/review/types.js";
import { paths, reviewSetup, type Paths } from "./core/review/settings.js";
import { reviewStep } from "./core/review/step.js";
import { countsLine } from "./core/review/verdicts.js";
import { runPlugins } from "./core/process/use.js";
import type { PluginDir } from "./core/process/read.js";
import { settingName, settingOf } from "./core/settings/machine.js";
import { type Io, resolvedRun } from "./cli-common.js";

type ReviewArgs = {
  readonly positionals: readonly string[];
  readonly io: Io;
};

type OutcomeMap = { readonly [O in Outcome as O["kind"]]: O };
type Lines = { readonly [K in keyof OutcomeMap]: (where: string, o: OutcomeMap[K]) => string };

const LINES: Lines = {
  posted: (w, o) =>
    `review ${w} round ${o.round} at ${o.head.slice(0, 8)}: ${countsLine(o.counts)} ($${o.costUsd.toFixed(2)})`,
  reused: (w, o) => `review ${w} at ${o.head.slice(0, 8)}: verdict of round ${o.round} reused`,
  already: (w, o) => `${w} was already reviewed at ${o.head.slice(0, 8)}; nothing to do`,
  "no-progress": (w, o) => `review ${w} at ${o.head.slice(0, 8)}: no progress, ${o.why}; labelled needs-human`,
  moved: (w, o) =>
    `MOVED: ${w} moved from ${o.from.slice(0, 8)} to ${o.to.slice(0, 8)} during the review; nothing posted`,
};

function lineAs<K extends keyof OutcomeMap>(kind: K, where: string, o: OutcomeMap[K]): string {
  return LINES[kind](where, o);
}

function outcomeLine(mark: string, n: number, o: Outcome): string {
  return lineAs(o.kind, `${mark}${n}`, o);
}

type Target = { readonly project: string; readonly number: number };

function changeNumber(n: string | undefined): number | "bad" {
  return n !== undefined && /^[1-9]\d{0,9}$/.test(n) ? Number(n) : "bad";
}

function reviewTarget(positionals: readonly string[]): Target | "bad" {
  const [project = "", n] = positionals;
  const number = changeNumber(n);
  return positionals.length === 2 && plainName(project) && number !== "bad" ? { project, number } : "bad";
}

function reviewPaths(env: NodeJS.ProcessEnv): ReturnType<typeof paths> {
  return settingOf(env, "dryRun") === "1"
    ? {
        kind: "failed",
        reason: `${settingName("dryRun")} is set, and a reviewer spends on model runs; run it without the dry run`,
      }
    : paths(env);
}

async function runReview(target: Target, io: Io, p: Paths, plugins: readonly PluginDir[]): Promise<number> {
  const { project, number: n } = target;
  const opened = await openProject({ env: io.env, log: (line) => io.err(`${line}\n`) });
  if (opened.kind === "failed") {
    io.err(`agent-factory review: ${opened.reason}\n`);
    return 1;
  }
  const forge = opened.value.forge;
  const factory = await factoryLogin(forge);
  const round =
    factory.kind === "ok"
      ? await reviewRound(
          reviewSetup({ env: io.env, forge, factory: factory.value, project, number: n, paths: p, plugins }),
        )
      : factory;
  if (round.kind === "failed") {
    io.err(`agent-factory review: ${round.reason}\n`);
    return 1;
  }
  io.out(`${outcomeLine(forge.mark, n, round.value)}\n`);
  return round.value.kind === "moved" ? 3 : 0;
}

export async function reviewCommand({ positionals, io }: ReviewArgs): Promise<number> {
  const target = reviewTarget(positionals);
  if (target === "bad") {
    io.err("usage: agent-factory review <project> <number>\n");
    return 64;
  }
  return resolvedRun("review", target.project, io, (resolved) => reviewResolved(target, resolved));
}

async function reviewResolved(target: Target, io: Io): Promise<number> {
  const p = reviewPaths(io.env);
  const used = p.kind === "ok" ? await runPlugins({ home: p.value.home, project: target.project, env: io.env }) : p;
  if (used.kind === "failed" || p.kind === "failed") {
    io.err(`agent-factory review: ${used.kind === "failed" ? used.reason : ""}\n`);
    return 1;
  }
  io.err(used.value.warnings.map((w) => `warning: ${w}\n`).join(""));
  return runReview(target, io, p.value, used.value.plugins);
}

async function factoryLogin(forge: Forge): Promise<Result<string>> {
  const me = await forge.me();
  return me.kind === "ok"
    ? me
    : { kind: "failed", reason: `cannot tell which login the factory posts as: ${me.reason}` };
}

export async function reviewStepFor(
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
