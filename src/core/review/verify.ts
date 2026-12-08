// verify — the verify runs of a review round, each in the round's run folder with its findings in findings.json, then
// the findings sorted by their verdicts and the round's spend summed (docs/adr/0031-review-runs-what-is-measured.md):
//
//   one pass   below the one-way door: every merged finding in one verify pass on the logic model, as the eval
//              measures it
//   per kind   a one-way door: one verify pass per kind that has any, rule findings on the rule model and logic on the
//              logic model; each rules only on findings of its own kind, so one pass cannot overrule the other

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Result } from "../forge/api.js";
import type { ModelAnswer } from "./model.js";
import { runPass } from "./pass.js";
import { attempt } from "./safe.js";
import type { Ctx, Found, FoundSorted, Spent } from "./types.js";
import { readVerdicts, sortFindings, VERIFY_SCHEMA, type Verdict } from "./verdicts.js";

type Checked = { readonly verdicts: readonly Verdict[]; readonly answer: ModelAnswer | "none" };

type Kind = "rule" | "logic" | "all";

function modelOf(ctx: Ctx, kind: Kind): string {
  return kind === "rule" ? ctx.setup.models.rule : ctx.setup.models.logic;
}

async function verifySubset(ctx: Ctx, folder: string, subset: readonly Found[], kind: Kind): Promise<Result<Checked>> {
  const wrote = await attempt(
    () => writeFile(join(folder, "findings.json"), JSON.stringify(subset)),
    "cannot write findings.json",
  );
  if (wrote.kind === "failed") {
    return wrote;
  }
  const ran = await runPass(ctx, folder, {
    name: kind === "all" ? "verify" : `verify (${kind})`,
    model: modelOf(ctx, kind),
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

async function verifyKind(ctx: Ctx, folder: string, findings: readonly Found[], kind: Kind): Promise<Result<Checked>> {
  const subset = kind === "all" ? findings : findings.filter((f) => f.kind === kind);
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

async function checkAll(
  ctx: Ctx,
  folder: string,
  findings: readonly Found[],
  kinds: readonly Kind[],
): Promise<Result<readonly Checked[]>> {
  const done: Checked[] = [];
  for (const kind of kinds) {
    const one = await verifyKind(ctx, folder, findings, kind);
    if (one.kind === "failed") {
      return one;
    }
    done.push(one.value);
  }
  return { kind: "ok", value: done };
}

export async function verifyAll(
  ctx: Ctx,
  folder: string,
  run: { readonly found: readonly ModelAnswer[]; readonly findings: readonly Found[]; readonly perKind: boolean },
): Promise<Result<{ readonly sorted: readonly FoundSorted[]; readonly spent: Spent }>> {
  const kinds: readonly Kind[] = run.perKind ? ["rule", "logic"] : ["all"];
  const all = await checkAll(ctx, folder, run.findings, kinds);
  if (all.kind === "failed") {
    return all;
  }
  return {
    kind: "ok",
    value: {
      sorted: sortFindings(
        run.findings,
        all.value.flatMap((c) => c.verdicts),
      ),
      spent: spentOf(
        run.found,
        all.value.map((c) => c.answer),
      ),
    },
  };
}
