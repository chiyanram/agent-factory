// verify — the verify runs of a review round: the merged findings split by kind, one verify pass per kind that has
// any (rule findings on the rule model, logic on the logic model), each in the round's run folder with its subset in
// findings.json, then the findings sorted by their verdicts and the round's spend summed. Each verify pass rules only
// on findings of its own kind, so one pass cannot overrule the other.

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Result } from "../forge/api.js";
import type { ModelAnswer } from "./model.js";
import { failed, runPass } from "./pass.js";
import { attempt } from "./safe.js";
import type { Ctx, Found, FoundSorted, Spent } from "./types.js";
import { readVerdicts, sortFindings, VERIFY_SCHEMA, type Verdict } from "./verdicts.js";

type Checked = { readonly verdicts: readonly Verdict[]; readonly answer: ModelAnswer | "none" };

async function verifySubset(
  ctx: Ctx,
  folder: string,
  subset: readonly Found[],
  kind: "rule" | "logic",
): Promise<Result<Checked>> {
  const wrote = await attempt(
    () => writeFile(join(folder, "findings.json"), JSON.stringify(subset)),
    "cannot write findings.json",
  );
  if (wrote.kind === "failed") {
    return wrote;
  }
  const model = kind === "rule" ? ctx.setup.models.rule : ctx.setup.models.logic;
  const ran = await runPass(ctx, folder, {
    name: `verify (${kind})`,
    model,
    schema: VERIFY_SCHEMA,
    prompt: ctx.setup.prompts.verify,
    part: { kind: "verify pass" },
  });
  if (ran.kind === "failed") {
    return ran;
  }
  return checked(subset, ran.value);
}

function checked(subset: readonly Found[], answer: ModelAnswer): Result<Checked> {
  const read = readVerdicts(answer.output);
  if (read.kind === "failed") {
    return read;
  }
  const ids = new Set(subset.map((f) => f.id));
  return { kind: "ok", value: { verdicts: read.value.filter((v) => ids.has(v.id)), answer } };
}

async function verifyKind(
  ctx: Ctx,
  folder: string,
  findings: readonly Found[],
  kind: "rule" | "logic",
): Promise<Result<Checked>> {
  const subset = findings.filter((f) => f.kind === kind);
  return subset.length === 0
    ? { kind: "ok", value: { verdicts: [], answer: "none" } }
    : verifySubset(ctx, folder, subset, kind);
}

function spentOf(found: readonly ModelAnswer[], verified: readonly (ModelAnswer | "none")[]): Spent {
  const answers = verified.filter((a): a is ModelAnswer => a !== "none");
  const sum = (list: readonly ModelAnswer[], of: (a: ModelAnswer) => number) => list.reduce((s, a) => s + of(a), 0);
  return {
    costUsd: sum(found, (a) => a.costUsd) + sum(answers, (a) => a.costUsd),
    find: sum(found, (a) => a.tokens),
    verify: sum(answers, (a) => a.tokens),
  };
}

export async function verifyAll(
  ctx: Ctx,
  folder: string,
  found: readonly ModelAnswer[],
  findings: readonly Found[],
): Promise<Result<{ readonly sorted: readonly FoundSorted[]; readonly spent: Spent }>> {
  const rule = await verifyKind(ctx, folder, findings, "rule");
  const logic = rule.kind === "ok" ? await verifyKind(ctx, folder, findings, "logic") : rule;
  if (rule.kind === "failed" || logic.kind === "failed") {
    return logic.kind === "failed" ? logic : failed("the verify pass failed");
  }
  return {
    kind: "ok",
    value: {
      sorted: sortFindings(findings, [...rule.value.verdicts, ...logic.value.verdicts]),
      spent: spentOf(found, [rule.value.answer, logic.value.answer]),
    },
  };
}
