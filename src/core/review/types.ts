// types — the shapes a review round (round.ts) and the files beside it all use: the round's setup and outcome, its
// context, the lens plan, and the findings, spend and lens counts a round has after its verify passes. They live apart
// from round.ts, so no file beside it imports from round.ts.

import type { Change, Forge } from "../forge/types.js";
import type { PluginDir } from "../process/read.js";
import type { Acted, FoundByRule } from "./acted-on.js";
import type { History } from "./history.js";
import type { Lens, Merged } from "./lenses.js";
import type { Sessions } from "./live.js";
import type { Model } from "./model.js";
import type { RunLimits } from "./settings.js";
import type { Skills } from "./skills.js";
import type { Counts, Finding, Sorted } from "./verdicts.js";

export type ReviewSetup = {
  readonly forge: Forge;
  readonly number: number;
  readonly factory: string;
  readonly label: string;
  readonly repo: string;
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly project: string;
  readonly plugins: readonly PluginDir[];
  readonly packDir: string;
  readonly recordsDir: string;
  readonly runsDir: string;
  readonly prompts: { readonly find: string; readonly verify: string };
  readonly models: { readonly find: string; readonly rule: string; readonly logic: string };
  readonly maxUsd: string;
  readonly limits: RunLimits;
  readonly model: Model;
  readonly sessions: Sessions;
  readonly maxRuns: number;
  readonly maxFinders: number;
};

export type Outcome =
  | {
      readonly kind: "posted";
      readonly round: number;
      readonly head: string;
      readonly counts: Counts;
      readonly costUsd: number;
      readonly tokens: number;
      readonly acted: Acted | "none";
      readonly lenses: Readonly<Record<string, number>>;
      readonly citesNotFound: number;
      readonly found: FoundByRule;
      readonly skillsMissing: readonly string[];
    }
  | { readonly kind: "reused"; readonly round: number; readonly head: string; readonly actOn: number }
  | { readonly kind: "already"; readonly head: string; readonly actOn: number }
  | { readonly kind: "no-progress"; readonly head: string; readonly why: string }
  | { readonly kind: "moved"; readonly from: string; readonly to: string };

export type Ctx = {
  readonly setup: ReviewSetup;
  readonly change: Change;
  readonly past: History;
  readonly deviations: readonly string[];
  readonly skills: Skills;
};

export type Spent = { readonly costUsd: number; readonly find: number; readonly verify: number };

export type Found = Merged<Finding>;
export type FoundSorted = Found & { readonly bucket: Sorted["bucket"]; readonly why: string };

export type Plan = { readonly lenses: readonly Lens[]; readonly strongest: boolean };

export type Reviewed = {
  readonly sorted: readonly FoundSorted[];
  readonly spent: Spent;
  readonly lenses: Readonly<Record<string, number>>;
};
