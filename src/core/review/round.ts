// round — one review round on a claimed change: pack → find → verify → post (#22; ported from start-reviewer.sh, #138).
//
//   1 The rounds so far come from the factory's own summary notes (history.ts). A head already reviewed is left alone.
//   2 The context pack for the head; from round 2, the interdiff since the last reviewed head (pack.ts). Its contract
//     is the approved spec of the ticket the change's factory/<ticket> branch names, read from the local spec store
//     with the ticket's approval record (#224); a change on another branch names no spec and is refused. The same
//     patch-id as the last round reuses its verdict, with no model run; when that verdict still has Act on findings the
//     writer made no progress, and the change goes to the human (ADR-0011 D14). An empty change goes there too.
//   3 After 3 posted rounds the change goes to the human; a reused verdict is no round. The orchestrator
//     counts the same rounds from its records against the same cap (table.ts).
//   4 FIND, one fresh finder run per lens the blast radius picks, in parallel (lenses.ts, finders.ts): one finder
//     below the one-way door, and for a one-way door every lens on the strongest model (the logic model), with the
//     test-integrity lens when an existing test changed. Their findings merge by file:line and rule, then VERIFY:
//     one pass on the logic model below the one-way door, once per kind for a one-way door (verify.ts). The verify
//     instructions are the verify-pass role card, the one the design review reads too. Each is a fresh read-only run
//     in a folder that holds only its pack and the code with every rule file removed (code.ts, model.ts). Each lens's
//     unique verified findings are kept with the head and posted in the summary, so a lens that adds none can be
//     retired.
//   5 Before anything is posted, the head must still be the reviewed one; else MOVED, and nothing is posted.
//   6 One thread per Act on and Consider finding at its file:line; then the status box (status.ts) labels needs-human for
//     a protected file not listed before; then one summary note, last, since it marks the round done. The verdict is
//     kept with the head before anything is posted (resume.ts), so a round that failed halfway resumes posting from it
//     with no model run, and skips each thread it posted. No verdict ever approves or merges, and zero findings is not
//     a pass.
//
// Every rubric and the pack are read before any run, so a missing one spends nothing.

import type { LaneProps } from "../lane.js";
import { readFile, rm } from "node:fs/promises";
import { readBound } from "../approval.js";
import { goAhead } from "../start.js";
import { BRANCH_PREFIX } from "../dispatch/steps.js";
import { MAX_REVIEW_ROUNDS } from "../dispatch/table.js";
import type { Done, Result } from "../forge/api.js";
import { checkCites } from "../cite-check.js";
import { hostGit } from "../git.js";
import type { At } from "../kept.js";
import { history } from "./history.js";
import { BASELINE, lensSetupOf, roundLenses, touchedOf, type LensRubric, type LensSetup } from "./finders.js";
import { mergeFindings, pickLenses, uniqueByLens, type LensCount, type Touched } from "./lenses.js";
import { holdRun } from "./live.js";
import { deviationNotes } from "./deviations.js";
import { buildPack, type Approval, type Pack, type SpecSource } from "./pack.js";
import { ENGINE_PROCESS, type PluginDir, type Process } from "../process/read.js";
import { findSkills, type Skills } from "./skills.js";
import { plainName, type SpecStore } from "../spec.js";
import { issuesFrom, specStoreOf } from "../spec-store.js";
import { findAll, placed, rubrics, runFolder, type Finder } from "./find.js";
import { failed, keep } from "./pass.js";
import { label, note, post } from "./post-round.js";
import { keepVerdict, readVerdict, type Verdict } from "./resume.js";
import { verifyAll } from "./verify.js";
import type { Ctx, Outcome, Plan, ReviewSetup, Reviewed } from "./types.js";

export const VERIFY_PASSES = 2;

async function load(setup: ReviewSetup): Promise<Result<Omit<Ctx, "skills">>> {
  const change = await setup.forge.change({ number: setup.number });
  if (change.kind === "failed") {
    return change;
  }
  if (change.value.state !== "opened" || !change.value.labels.includes(setup.label)) {
    return failed(
      `${setup.forge.mark}${setup.number} is not an open change carrying ${setup.label}; claim it first, so it gets one run at a time`,
    );
  }
  const notes = await setup.forge.notes({ number: setup.number });
  return notes.kind === "ok"
    ? {
        kind: "ok",
        value: {
          setup,
          change: change.value,
          past: history({ notes: notes.value, factory: setup.factory }),
          deviations: deviationNotes(notes.value, setup.factory),
        },
      }
    : notes;
}

async function defaultBranch(ctx: Ctx): Promise<Result<string>> {
  return ctx.setup.forge.defaultBranch();
}

async function specFor(ctx: Ctx, lanes: readonly LaneProps[]): Promise<Result<SpecSource>> {
  const s = ctx.setup;
  const branch = ctx.change.sourceBranch;
  const ticket = branch.startsWith(BRANCH_PREFIX) ? branch.slice(BRANCH_PREFIX.length) : "";
  if (!plainName(ticket)) {
    return failed(
      `${s.forge.mark}${s.number} is on ${branch}, not ${BRANCH_PREFIX}<ticket>, so it names no spec to review against; a person reviews it`,
    );
  }
  const store = specStoreOf({ env: s.env, home: s.home, open: issuesFrom(s.forge) });
  if (store.kind === "failed") {
    return store;
  }
  const approval = await approvalFor({ home: s.home, project: s.project, ticket, lanes, store: store.value });
  return approval.kind === "failed"
    ? approval
    : {
        kind: "ok",
        value: {
          store: store.value,
          project: s.project,
          ticket,
          approval: approval.value,
        },
      };
}

async function approvalFor(where: {
  readonly home: string;
  readonly project: string;
  readonly ticket: string;
  readonly lanes: readonly LaneProps[];
  readonly store: SpecStore;
}): Promise<Result<Approval>> {
  const stored = await readBound(where);
  if (stored.kind !== "missing") {
    return stored.kind === "refused"
      ? failed(stored.reason)
      : {
          kind: "ok",
          value: { kind: "approved", hash: stored.record.spec_hash, by: stored.record.by, at: stored.record.at },
        };
  }
  const go = await goAhead(where);
  return go.kind === "go" && go.said === "started"
    ? { kind: "ok", value: { kind: "approved", hash: go.spec.hash, by: go.by, at: go.at } }
    : { kind: "ok", value: { kind: "none" } };
}

async function reviewSkills(plugins: readonly PluginDir[]): Promise<Result<Skills>> {
  const skills = await findSkills(plugins, ENGINE_PROCESS.baseline);
  return skills.present.length === 0
    ? failed(
        `the review baseline has no skill left: no listed plugin has skills/<name>/SKILL.md for ${skills.missing.join(", ")}; list one in the project's "plugins" and pin it`,
      )
    : { kind: "ok", value: skills };
}

async function packFor(ctx: Ctx): Promise<Result<Pack>> {
  const branch = await defaultBranch(ctx);
  if (branch.kind === "failed") {
    return branch;
  }
  const s = ctx.setup;
  const spec = await specFor(ctx, ENGINE_PROCESS.lanes);
  if (spec.kind === "failed") {
    return spec;
  }
  const last = ctx.past.last;
  return buildPack({
    repo: s.repo,
    env: s.env,
    change: ctx.change,
    defaultBranch: branch.value,
    plugins: s.plugins,
    baseline: ctx.skills.present,
    previous: last.kind === "round" ? { kind: "head", sha: last.head } : { kind: "none" },
    spec: spec.value,
    deviations: ctx.deviations,
    dir: s.packDir,
    mark: s.forge.mark,
  });
}

type Now = { readonly kind: "same" } | { readonly kind: "moved"; readonly to: string };

async function moved(ctx: Ctx): Promise<Result<Now>> {
  const now = await ctx.setup.forge.change({ number: ctx.setup.number });
  if (now.kind === "failed") {
    return now;
  }
  return {
    kind: "ok",
    value: now.value.sha === ctx.change.sha ? { kind: "same" } : { kind: "moved", to: now.value.sha },
  };
}

async function guarded(ctx: Ctx, act: () => Promise<Result<Outcome>>): Promise<Result<Outcome>> {
  const now = await moved(ctx);
  if (now.kind === "failed") {
    return now;
  }
  return now.value.kind === "same"
    ? act()
    : { kind: "ok", value: { kind: "moved", from: ctx.change.sha, to: now.value.to } };
}

async function empty(ctx: Ctx): Promise<Result<Outcome>> {
  const labelled = await label(ctx);
  return labelled.kind === "ok"
    ? { kind: "ok", value: { kind: "no-progress", head: ctx.change.sha, why: "the change is empty" } }
    : labelled;
}

async function reuseNote(ctx: Ctx, pack: Pack, round: number, actOn: number): Promise<Done> {
  const labelled = actOn > 0 ? await label(ctx) : ({ kind: "ok" } as const);
  return labelled.kind === "ok"
    ? note(ctx, `round ${round} reused · head ${pack.head} · patch-id ${pack.patchId}`)
    : labelled;
}

async function reuse(ctx: Ctx, pack: Pack, round: number): Promise<Result<Outcome>> {
  const actOn = ctx.past.actOn.get(pack.patchId) ?? 0;
  const posted = await reuseNote(ctx, pack, round, actOn);
  if (posted.kind === "failed") {
    return posted;
  }
  return actOn > 0
    ? {
        kind: "ok",
        value: {
          kind: "no-progress",
          head: pack.head,
          why: `the patch is unchanged since round ${round} with ${actOn} Act on open`,
        },
      }
    : { kind: "ok", value: { kind: "reused", round, head: pack.head, actOn } };
}

type Inputs = { readonly text: string; readonly rubrics: readonly LensRubric[] };

async function inputs(ctx: Ctx, pack: Pack, plan: Plan): Promise<Result<Inputs>> {
  const text = await readFile(pack.path, "utf8").catch(() => undefined);
  const read = text === undefined ? failed(`cannot read the pack ${pack.path}`) : await rubrics(ctx, plan, pack);
  return read.kind === "ok" ? { kind: "ok", value: { text: text ?? "", rubrics: read.value } } : read;
}

async function throughVerify(ctx: Ctx, run: string, plan: Plan, finders: readonly Finder[]): Promise<Result<Reviewed>> {
  const sorted = await verifyAll(ctx, run, {
    found: finders.map((f) => f.answer),
    findings: mergeFindings(finders),
    perKind: plan.strongest,
  });
  if (sorted.kind === "failed") {
    return sorted;
  }
  const lenses = uniqueByLens(
    plan.lenses.map((l) => l.name),
    sorted.value.sorted,
  );
  return { kind: "ok", value: { ...sorted.value, lenses } };
}

async function findAndVerify(ctx: Ctx, run: string, pack: Pack, plan: Plan): Promise<Result<Reviewed>> {
  const given = await inputs(ctx, pack, plan);
  if (given.kind === "failed") {
    return given;
  }
  const ready = await placed(ctx, run, pack, given.value.text);
  if (ready.kind === "failed") {
    return ready;
  }
  const model = plan.strongest ? ctx.setup.models.logic : ctx.setup.models.find;
  const finders = await findAll(ctx, plan, given.value.rubrics, { pack, text: given.value.text, model });
  return finders.kind === "ok" ? throughVerify(ctx, run, plan, finders.value) : finders;
}

async function lensInputs(ctx: Ctx): Promise<Result<{ readonly setup: LensSetup; readonly own: Process }>> {
  const setup = await lensSetupOf(ctx.setup);
  if (setup.kind === "failed") {
    return setup;
  }
  return { kind: "ok", value: { setup: setup.value, own: ENGINE_PROCESS } };
}

async function touchedFiles(ctx: Ctx, pack: Pack): Promise<Result<readonly Touched[]>> {
  const status = await hostGit({
    args: ["diff", "--name-status", "--no-renames", "-z", pack.base, pack.head],
    repo: { kind: "repo", path: ctx.setup.repo },
    env: ctx.setup.env,
    stdin: { kind: "none" },
  });
  return status.kind === "ok"
    ? { kind: "ok", value: touchedOf(status.stdout) }
    : failed("cannot list the files the change touches, to pick its lenses");
}

function countOf(own: Process, lane: Pack["lane"]): LensCount {
  return own.lanes.find((l) => l.name === lane)?.lenses ?? "all";
}

async function planFor(ctx: Ctx, pack: Pack): Promise<Result<Plan>> {
  const given = await lensInputs(ctx);
  if (given.kind === "failed") {
    return given;
  }
  const files = await touchedFiles(ctx, pack);
  if (files.kind === "failed") {
    return files;
  }
  const { setup, own } = given.value;
  const pick = pickLenses({
    lenses: roundLenses(setup.lenses),
    lane: pack.lane,
    count: countOf(own, pack.lane),
    touched: files.value,
    oneWayDoor: setup.oneWayDoor,
    testFiles: setup.testFiles,
  });
  return { kind: "ok", value: pick.lenses.length === 0 ? { ...pick, lenses: [BASELINE] } : pick };
}

async function passes(ctx: Ctx, pack: Pack): Promise<Result<Reviewed>> {
  const plan = await planFor(ctx, pack);
  if (plan.kind === "failed") {
    return plan;
  }
  const run = await runFolder(ctx);
  if (run.kind === "failed") {
    return run;
  }
  try {
    const reviewed = await findAndVerify(ctx, run.value, pack, plan.value);
    if (reviewed.kind === "ok") {
      await keep(ctx, "lenses", { lane: pack.lane, strongest: plan.value.strongest, unique: reviewed.value.lenses });
    }
    return reviewed;
  } finally {
    await rm(run.value, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function review(ctx: Ctx, pack: Pack): Promise<Result<Outcome>> {
  if (ctx.past.rounds >= MAX_REVIEW_ROUNDS) {
    return failed(
      `${ctx.setup.forge.mark}${ctx.setup.number} has had ${MAX_REVIEW_ROUNDS} review rounds; it goes to the human (label needs-human)`,
    );
  }
  const verdict = await verdictFor(ctx, pack);
  return verdict.kind === "ok" ? guarded(ctx, () => post(ctx, pack, verdict.value)) : verdict;
}

async function verdictFor(ctx: Ctx, pack: Pack): Promise<Result<Verdict>> {
  const at = { recordsDir: ctx.setup.recordsDir, change: ctx.setup.number, head: pack.head };
  const kept = await readVerdict(at);
  return kept === "none" ? freshVerdict(ctx, pack, at) : { kind: "ok", value: kept };
}

async function freshVerdict(ctx: Ctx, pack: Pack, at: At): Promise<Result<Verdict>> {
  const result = await passes(ctx, pack);
  if (result.kind === "failed") {
    return result;
  }
  const cited = await checkCites({ repo: ctx.setup.repo, env: ctx.setup.env, sha: pack.head }, result.value.sorted);
  const verdict = { ...result.value, sorted: cited.findings, citesNotFound: cited.notFound };
  const kept = await keepVerdict(at, verdict);
  return kept.kind === "ok" ? { kind: "ok", value: verdict } : kept;
}

async function decideRound(ctx: Ctx, pack: Pack): Promise<Result<Outcome>> {
  const last = ctx.past.last;
  if (pack.patchId === "") {
    return guarded(ctx, () => empty(ctx));
  }
  if (last.kind === "round" && last.patchId === pack.patchId) {
    return guarded(ctx, () => reuse(ctx, pack, last.round));
  }
  return review(ctx, pack);
}

function alreadyReviewed(ctx: Pick<Ctx, "past" | "change">): Outcome | "no" {
  const last = ctx.past.last;
  if (last.kind !== "round" || last.head !== ctx.change.sha) {
    return "no";
  }
  return { kind: "already", head: last.head, actOn: ctx.past.actOn.get(last.patchId) ?? 0 };
}

export async function reviewRound(setup: ReviewSetup): Promise<Result<Outcome>> {
  const held = await holdRun({
    repo: setup.repo,
    number: setup.number,
    sessions: setup.sessions,
    maxRuns: setup.maxRuns,
  });
  if (held.kind === "failed") {
    return failed(`${setup.forge.mark}${setup.number}: ${held.reason}`);
  }
  try {
    return await heldRound(setup);
  } finally {
    await held.value.release();
  }
}

async function heldRound(setup: ReviewSetup): Promise<Result<Outcome>> {
  const ctx = await load(setup);
  if (ctx.kind === "failed") {
    return ctx;
  }
  const done = alreadyReviewed(ctx.value);
  if (done !== "no") {
    return { kind: "ok", value: done };
  }
  const skills = await reviewSkills(setup.plugins);
  if (skills.kind === "failed") {
    return skills;
  }
  const withSkills = { ...ctx.value, skills: skills.value };
  const pack = await packFor(withSkills);
  return pack.kind === "ok" ? decideRound(withSkills, pack.value) : pack;
}
