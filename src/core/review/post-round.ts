// post-round — the posting of a review round: the Act on findings kept, one thread per Act on and Consider finding at
// its file:line, the needs-human label for a protected file not listed before, then the summary note last, with the
// counts, the spend, the status box and the unique findings per lens. The Act on findings are kept before anything is
// posted, because a rework run reads them. Each thread's finding id is kept once it is posted (resume.ts), so a round
// that resumes after a failure skips it. A protected file labels the change once, so a person who cleared
// needs-human is not stopped again.

import type { Done, Result } from "../forge/api.js";
import { hostGit } from "../git.js";
import type { Post } from "../post.js";
import { keepActOn } from "./act-on.js";
import { actedSince, foundOf, keepTracked, type Acted } from "./acted-on.js";
import { protectedLine } from "./history.js";
import type { Pack } from "./pack.js";
import { failed } from "./pass.js";
import { keepPosted, postedIds, type Verdict } from "./resume.js";
import type { Skills } from "./skills.js";
import { statusBox, type Box } from "./status.js";
import type { Ctx, Outcome } from "./types.js";
import { BUCKET_NAMES, counts, countsLine, quoteOf, type Sorted } from "./verdicts.js";

export const NEEDS_HUMAN = "needs-human";

export function note(
  ctx: Ctx,
  title: string,
  items: readonly string[] = [],
  fields: Post["fields"] = [],
): Promise<Done> {
  return ctx.setup.forge.note({ number: ctx.setup.number, post: { seat: "reviewer", title, fields, items } });
}

export function label(ctx: Ctx): Promise<Done> {
  return ctx.setup.forge.addLabel({ number: ctx.setup.number, label: NEEDS_HUMAN });
}

function threadPost(f: Sorted, criteria: readonly string[]): Post {
  const quote = quoteOf(f, criteria);
  return {
    seat: "reviewer",
    title: `${BUCKET_NAMES[f.bucket]} ${f.id} (${f.severity}, ${f.category}, ${f.rule}): ${f.finding}`,
    fields: [
      ...(quote === "" ? [] : [{ label: "Criterion", value: quote }]),
      { label: "Fix", value: f.fix },
      { label: "Evidence", value: `${f.grade} · ${f.evidence}` },
    ],
    items: [],
  };
}

function threadable(f: Sorted, posted: ReadonlySet<string>): boolean {
  return (f.bucket === "act_on" || f.bucket === "consider") && !posted.has(f.id);
}

async function threads(ctx: Ctx, head: string, sorted: readonly Sorted[], criteria: readonly string[]): Promise<Done> {
  const at = { recordsDir: ctx.setup.recordsDir, change: ctx.setup.number, head };
  const posted = new Set(await postedIds(at));
  for (const f of sorted.filter((x) => threadable(x, posted))) {
    const sent = await ctx.setup.forge.lineFinding({
      change: ctx.change,
      at: { file: f.file, line: f.line },
      post: threadPost(f, criteria),
    });
    if (sent.kind === "failed") {
      return sent;
    }
    posted.add(f.id);
    await keepPosted(at, posted);
  }
  return { kind: "ok" };
}

async function show(ctx: Ctx, rev: string, path: string): Promise<string> {
  const shown = await hostGit({
    args: ["show", `${rev}:${path}`],
    repo: { kind: "repo", path: ctx.setup.repo },
    env: ctx.setup.env,
    stdin: { kind: "none" },
  });
  return shown.kind === "ok" ? shown.stdout : "";
}

async function boxFor(ctx: Ctx, pack: Pack): Promise<Result<Box>> {
  const names = await hostGit({
    args: ["diff", "--name-only", "--no-renames", "-z", pack.base, pack.head],
    repo: { kind: "repo", path: ctx.setup.repo },
    env: ctx.setup.env,
    stdin: { kind: "none" },
  });
  if (names.kind !== "ok") {
    return failed(
      `cannot list the files the change touches: ${names.kind === "refused" ? names.reason : names.stderr.trim()}`,
    );
  }
  const touched = names.stdout.split("\u0000").filter((f) => f !== "");
  return statusBox({ touched, before: (p) => show(ctx, pack.base, p), after: (p) => show(ctx, pack.head, p) });
}

function findingLine(f: Sorted, name: string, criteria: readonly string[]): string {
  const quote = quoteOf(f, criteria);
  const line = `${name} · ${BUCKET_NAMES[f.bucket]} ${f.id} ${f.file}:${f.line} ${f.rule} (${f.category}): ${f.finding} (${f.why})`;
  return quote === "" ? line : `${line} · criterion ${quote}`;
}

function findingLines(
  sorted: readonly Sorted[],
  axis: "standards" | "spec",
  name: string,
  criteria: readonly string[],
): readonly string[] {
  const mine = sorted.filter((f) => f.axis === axis);
  return mine.length === 0 ? [`${name} · none`] : mine.map((f) => findingLine(f, name, criteria));
}

function boxLines(box: Box): readonly string[] {
  return [
    ...box.protected.map((p) => `Protected · ${p}`),
    ...box.build.map((p) => `Build · ${p}`),
    ...box.added.map((d) => `New dependency · ${d}`),
  ];
}

function summaryItems(sorted: readonly Sorted[], box: Box, criteria: readonly string[]): readonly string[] {
  const zero =
    sorted.length === 0 ? ["No findings. That is not a pass: the human still reviews before merge (ADR-0012 S10)"] : [];
  return [
    ...zero,
    ...findingLines(sorted, "standards", "Standards", criteria),
    ...findingLines(sorted, "spec", "Spec", criteria),
    ...boxLines(box),
  ];
}

function freshProtected(ctx: Ctx, box: Box): readonly string[] {
  return box.protected.filter((p) => !ctx.past.listed.has(protectedLine(p)));
}

async function threadsAndLabel(ctx: Ctx, pack: Pack, box: Box, sorted: readonly Sorted[]): Promise<Done> {
  const posted = await threads(ctx, pack.head, sorted, pack.criteria);
  return posted.kind === "ok" && freshProtected(ctx, box).length > 0 ? label(ctx) : posted;
}

async function actedOf(ctx: Ctx, head: string, sorted: readonly Sorted[]): Promise<Acted | "none"> {
  const at = { recordsDir: ctx.setup.recordsDir, change: ctx.setup.number, head };
  await keepTracked(at, sorted);
  const last = ctx.past.last;
  return last.kind === "round"
    ? actedSince({ ...at, repo: ctx.setup.repo, env: ctx.setup.env, since: last.head })
    : "none";
}

function missingLines(skills: Skills): readonly string[] {
  return skills.missing.length === 0 ? [] : [`Skills missing · ${skills.missing.join(", ")}`];
}

function lensesLine(lenses: Readonly<Record<string, number>>): string {
  return Object.entries(lenses)
    .map(([lens, n]) => `${lens} ${n}`)
    .join(" · ");
}

export async function post(ctx: Ctx, pack: Pack, result: Verdict): Promise<Result<Outcome>> {
  const box = await boxFor(ctx, pack);
  if (box.kind === "failed") {
    return box;
  }
  const kept = await keepActOn({
    recordsDir: ctx.setup.recordsDir,
    change: ctx.setup.number,
    head: pack.head,
    sorted: result.sorted,
  });
  if (kept.kind === "failed") {
    return kept;
  }
  const acted = await actedOf(ctx, pack.head, result.sorted);
  const labelled = await threadsAndLabel(ctx, pack, box.value, result.sorted);
  if (labelled.kind === "failed") {
    return labelled;
  }
  const round = ctx.past.rounds + 1;
  const c = counts(result.sorted);
  const spent = `$${result.spent.costUsd.toFixed(2)} · find ${result.spent.find} tokens · verify ${result.spent.verify} tokens`;
  const summary = await note(
    ctx,
    `round ${round} · head ${pack.head} · patch-id ${pack.patchId} · ${countsLine(c)}`,
    [...summaryItems(result.sorted, box.value, pack.criteria), ...missingLines(ctx.skills)],
    [
      { label: "Spent at this head", value: spent },
      { label: "Unique findings per lens", value: lensesLine(result.lenses) },
    ],
  );
  return summary.kind === "ok"
    ? {
        kind: "ok",
        value: {
          kind: "posted",
          round,
          head: pack.head,
          counts: c,
          costUsd: result.spent.costUsd,
          tokens: result.spent.find + result.spent.verify,
          acted,
          lenses: result.lenses,
          citesNotFound: result.citesNotFound,
          found: foundOf(result.sorted),
          skillsMissing: ctx.skills.missing,
        },
      }
    : summary;
}
