// ci-wait — what a head that is not green at the git host's CI waits on, and whether that wait is past its cap. The
// clock starts when the head's ready check passed (NaN when it has not: no wait counted). A manual job, a skipped run
// or a canceled one waits on a person, so it has no cap; a canceled run starts no run (ADR-0030).

import type { Action, Waiting } from "./table.js";

export const DEFAULT_CI_WAIT_MINUTES = 120;

const WAITS: Readonly<Record<string, Waiting>> = {
  running: { wait: "ci", why: "CI is running at this head" },
  none: { wait: "ci", why: "no CI result at this head yet" },
  manual: { wait: "manual-ci", why: "a manual CI job waits for a person" },
  skipped: { wait: "ci-skipped", why: "CI skipped this head" },
  canceled: { wait: "ci-canceled", why: "CI was canceled at this head" },
};

function minutesSince(since: number, now: number): number {
  return Number.isFinite(since) ? Math.floor((now - since) / 60_000) : 0;
}

export function ciWait(input: {
  readonly pipeline: string;
  readonly head: string;
  readonly readyAt: number;
  readonly now: number;
  readonly cap: number;
}): Action {
  const waiting = WAITS[input.pipeline] ?? { wait: "ci", why: "waiting for CI" };
  const minutes = minutesSince(input.readyAt, input.now);
  return waiting.wait === "ci" && minutes > input.cap
    ? {
        kind: "needs-human",
        why: `CI has not finished at ${input.head.slice(0, 8)} after ${minutes} minutes (the cap is ${input.cap})`,
      }
    : { kind: "wait", ...waiting };
}
