// resume — a full round's verdict, kept with its head before anything is posted, and the id of each thread posted from
// it, so a round that failed halfway resumes posting with no model run and posts no thread twice. The summary note,
// posted last, still marks the round done (history.ts); until it is posted, the next pass at the same head reads the
// kept verdict back. A kept verdict that does not read back whole is no verdict, and the round runs in full again.

import type { Result } from "../forge/api.js";
import { BUCKETS, coreOf, oneOf, type FindingCore } from "../finding.js";
import { prop } from "../field.js";
import { keepJson, readKept, type At } from "../kept.js";
import type { FoundSorted, Reviewed, Spent } from "./types.js";
import { ownOf } from "./verdicts.js";

export const VERDICT_FILE = "verdict.json";
export const POSTED_FILE = "threads-posted.json";

export type Verdict = Reviewed & { readonly citesNotFound: number };

export function keepVerdict(at: At, verdict: Verdict): Promise<Result<string>> {
  return keepJson(at, VERDICT_FILE, verdict);
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function strings(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every((v) => typeof v === "string") ? value : undefined;
}

function lineEndOf(raw: unknown): Pick<FindingCore, "lineEnd"> {
  const end = prop(raw, "lineEnd");
  return typeof end === "number" && Number.isSafeInteger(end) ? { lineEnd: end } : {};
}

function coreKept(raw: unknown): FindingCore | undefined {
  const id = prop(raw, "id");
  const core = typeof id === "string" ? coreOf(raw, id, (t) => t) : undefined;
  return core === undefined ? undefined : { ...core, ...lineEndOf(raw) };
}

type Settled = Pick<FoundSorted, "lens" | "lenses" | "bucket" | "why">;

function settledOf(raw: unknown): Settled | undefined {
  const lens = prop(raw, "lens");
  const lenses = strings(prop(raw, "lenses"));
  const bucket = oneOf(prop(raw, "bucket"), BUCKETS);
  const why = prop(raw, "why");
  const whole = typeof lens === "string" && lenses !== undefined && bucket !== undefined && typeof why === "string";
  return whole ? { lens, lenses, bucket, why } : undefined;
}

function foundOf(raw: unknown): FoundSorted | undefined {
  const core = coreKept(raw);
  const own = ownOf(raw);
  const settled = settledOf(raw);
  return core === undefined || own === undefined || settled === undefined
    ? undefined
    : { ...core, source: "review", ...own, ...settled };
}

function numbers(value: unknown): Readonly<Record<string, number>> | undefined {
  const entries = typeof value === "object" && value !== null ? Object.entries(value) : undefined;
  return entries?.every(([, n]) => typeof n === "number") === true ? Object.fromEntries(entries) : undefined;
}

function spentOf(raw: unknown): Spent | undefined {
  const costUsd = prop(raw, "costUsd");
  const find = prop(raw, "find");
  const verify = prop(raw, "verify");
  return typeof costUsd === "number" && typeof find === "number" && typeof verify === "number"
    ? { costUsd, find, verify }
    : undefined;
}

function sortedOf(raw: unknown): readonly FoundSorted[] | undefined {
  const list: readonly unknown[] = Array.isArray(raw) ? raw : [undefined];
  const found = list.map(foundOf);
  return found.every((f) => f !== undefined) ? found : undefined;
}

function verdictOf(raw: unknown): Verdict | undefined {
  const sorted = sortedOf(prop(raw, "sorted"));
  const spent = spentOf(prop(raw, "spent"));
  const lenses = numbers(prop(raw, "lenses"));
  const citesNotFound = prop(raw, "citesNotFound");
  const whole = sorted !== undefined && spent !== undefined && lenses !== undefined;
  return whole && typeof citesNotFound === "number" ? { sorted, spent, lenses, citesNotFound } : undefined;
}

export async function readVerdict(at: At): Promise<Verdict | "none"> {
  const text = await readKept(at, VERDICT_FILE);
  return (text.kind === "ok" ? verdictOf(parsed(text.value)) : undefined) ?? "none";
}

export async function postedIds(at: At): Promise<ReadonlySet<string>> {
  const text = await readKept(at, POSTED_FILE);
  return new Set(strings(text.kind === "ok" ? parsed(text.value) : undefined) ?? []);
}

export async function keepPosted(at: At, ids: ReadonlySet<string>): Promise<void> {
  await keepJson(at, POSTED_FILE, [...ids]);
}
