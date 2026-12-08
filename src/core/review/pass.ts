// pass — one model pass of a review round, the find runs and the verify runs alike: its instructions read from the
// prompt file, the run in its folder under the pass's run limit, and its answer kept with the head when it carries a
// usage. A pass with no instructions spends nothing. A prompt file that is a role card gives its body only, as the
// design review reads it (process/cards.ts): the frontmatter is for the engine, not the model.

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RoundPart } from "../dispatch/spend.js";
import { prop } from "../field.js";
import type { Result } from "../forge/api.js";
import { scrubbedJson } from "../scrub.js";
import type { ModelAnswer, RunLimit } from "./model.js";
import { withFloor } from "./never.js";
import { attempt } from "./safe.js";
import type { RunLimits } from "./settings.js";
import type { Ctx } from "./types.js";

export function failed(reason: string): { readonly kind: "failed"; readonly reason: string } {
  return { kind: "failed", reason };
}

type Pass = {
  readonly name: string;
  readonly model: string;
  readonly schema: string;
  readonly prompt: string;
  readonly part: RoundPart;
};

export async function keep(ctx: Ctx, pass: string, answer: unknown): Promise<void> {
  const dir = join(ctx.setup.recordsDir, String(ctx.setup.number), ctx.change.sha);
  await attempt(async () => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await appendFile(
      join(
        dir,
        `reviewer-${pass
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/-$/, "")}.jsonl`,
      ),
      `${scrubbedJson(answer)}\n`,
      { mode: 0o600 },
    );
  }, "cannot keep the pass's answer");
}

function limitFor(limits: RunLimits, part: RoundPart): RunLimit {
  return part.kind === "finder" ? limits.finder : limits.verify;
}

const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---\r?\n/;

export function instructionsOf(text: string): string {
  return FRONTMATTER.test(text) ? text.replace(FRONTMATTER, "").trimStart() : text;
}

export async function runPass(ctx: Ctx, folder: string, pass: Pass): Promise<Result<ModelAnswer>> {
  const prompt = instructionsOf(await readFile(pass.prompt, "utf8").catch(() => ""));
  if (prompt === "") {
    return failed(`the review instructions are missing: ${pass.prompt}`);
  }
  const ran = await ctx.setup.model({
    folder,
    model: pass.model,
    schema: pass.schema,
    prompt: withFloor(prompt),
    name: `reviewer-${ctx.setup.number}`,
    maxUsd: ctx.setup.maxUsd,
    limit: limitFor(ctx.setup.limits, pass.part),
    part: pass.part,
  });
  const spent = ran.kind === "ok" ? ran.value.answer : ran.answer;
  if (prop(spent, "usage") !== undefined) {
    await keep(ctx, pass.name, spent);
  }
  return ran.kind === "ok"
    ? ran
    : failed(`${ctx.setup.forge.mark}${ctx.setup.number}: the ${pass.name} pass failed: ${ran.reason}`);
}
