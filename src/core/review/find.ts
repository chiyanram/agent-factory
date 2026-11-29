// find — the run folders and the find runs of a review round: a fresh folder per run, the code at the head with every
// rule file removed and the skills placed beside the pack, then one finder run per lens the round's plan picks, at
// most maxFinders at a time, each with its lens's rubric. The run folders go in a private folder (0700), never /tmp,
// where anyone can plant a CLAUDE.md above them. A failed finder fails the round only after all finders end, so each
// run's spend is metered.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Result } from "../forge/api.js";
import { copyCode } from "./code.js";
import { BASELINE, lensPack, rubricText, type LensRubric } from "./finders.js";
import type { Lens } from "./lenses.js";
import type { ModelAnswer } from "./model.js";
import type { Pack } from "./pack.js";
import { runPass } from "./pass.js";
import { attempt } from "./safe.js";
import { copySkills, type Skill } from "./skills.js";
import type { Ctx, Plan } from "./types.js";
import { FIND_SCHEMA, readFindings, type Finding } from "./verdicts.js";

export async function runFolder(ctx: Ctx): Promise<Result<string>> {
  const dir = ctx.setup.runsDir;
  return attempt(async () => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return mkdtemp(join(dir, "review-"));
  }, `cannot make a run folder in ${dir}`);
}

export async function placed(
  ctx: Ctx,
  folder: string,
  pack: Pack,
  text: string,
  lens: readonly Skill[] = [],
): Promise<Result<void>> {
  const copied = await copyCode({
    repo: ctx.setup.repo,
    sha: pack.head,
    into: join(folder, "code"),
    env: ctx.setup.env,
    prune: "rules",
  });
  const all = [...ctx.skills.present, ...pack.skills, ...lens];
  const skills = copied.kind === "ok" ? await copySkills(all, folder) : copied;
  return skills.kind === "failed"
    ? skills
    : attempt(() => writeFile(join(folder, "pack.md"), text), `cannot write the pack into ${folder}`);
}

export type Finder = { readonly lens: string; readonly findings: readonly Finding[]; readonly answer: ModelAnswer };

async function findIn(ctx: Ctx, folder: string, lens: Lens, model: string): Promise<Result<Finder>> {
  const found = await runPass(ctx, folder, {
    name: lens.name === BASELINE.name ? "find" : `find (${lens.name})`,
    model,
    schema: FIND_SCHEMA,
    prompt: ctx.setup.prompts.find,
    part: { kind: "finder", lens: lens.name },
  });
  if (found.kind === "failed") {
    return found;
  }
  const findings = readFindings(found.value.output, lens.name);
  return findings.kind === "ok"
    ? { kind: "ok", value: { lens: lens.name, findings: findings.value, answer: found.value } }
    : findings;
}

type Shared = { readonly pack: Pack; readonly text: string; readonly model: string };

async function findLens(ctx: Ctx, lens: Lens, rubric: LensRubric, shared: Shared): Promise<Result<Finder>> {
  const folder = await runFolder(ctx);
  if (folder.kind === "failed") {
    return folder;
  }
  try {
    const text = lensPack(shared.text, lens, rubric.text);
    const ready = await placed(ctx, folder.value, shared.pack, text, rubric.skills);
    return ready.kind === "ok" ? await findIn(ctx, folder.value, lens, shared.model) : ready;
  } finally {
    await rm(folder.value, { recursive: true, force: true }).catch(() => undefined);
  }
}

const NO_RUBRIC: LensRubric = { text: "", skills: [] };

export async function rubrics(ctx: Ctx, plan: Plan, pack: Pack): Promise<Result<readonly LensRubric[]>> {
  const from = { ...ctx.setup, master: pack.master, baseline: ctx.skills.present.map((s) => s.name) };
  const read = await Promise.all(plan.lenses.map((lens) => rubricText(lens, from)));
  const bad = read.find((r) => r.kind === "failed");
  return bad?.kind === "failed" ? bad : { kind: "ok", value: read.map((r) => (r.kind === "ok" ? r.value : NO_RUBRIC)) };
}

export async function findAll(
  ctx: Ctx,
  plan: Plan,
  read: readonly LensRubric[],
  shared: Shared,
): Promise<Result<readonly Finder[]>> {
  const most = Math.max(1, ctx.setup.maxFinders);
  const ran: Result<Finder>[] = [];
  for (let at = 0; at < plan.lenses.length; at += most) {
    const batch = plan.lenses.slice(at, at + most);
    ran.push(...(await Promise.all(batch.map((lens, i) => findLens(ctx, lens, read[at + i] ?? NO_RUBRIC, shared)))));
  }
  const bad = ran.find((r) => r.kind === "failed");
  return bad?.kind === "failed" ? bad : { kind: "ok", value: ran.flatMap((r) => (r.kind === "ok" ? [r.value] : [])) };
}
