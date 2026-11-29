// spec-next — the line `agent-factory spec` adds once a spec passes: the command that starts its design review. A
// loop that saw a STARTed ticket with no spec has ended, because a loop never waits on what only a person can change
// (orchestrator-loop.ts), so nothing runs the review until a person types `dispatch`. The line shows only when the
// ticket has a START, its lane has a design review, no loop runs for the project, and the design view (design.ts)
// says the review of this spec text is due, so a review that already ran or a loop that will run it says nothing: the
// line is then empty.

import { needsDesignReview, type LaneProps } from "../lane.js";
import type { Spec } from "../spec.js";
import { readStart } from "../start.js";
import { designView } from "./design.js";
import { loopRunning } from "./orchestrator-loop.js";
import { readRecords } from "./records.js";

export type SpecNextInput = {
  readonly home: string;
  readonly project: string;
  readonly ticket: string;
  readonly spec: Spec;
  readonly lanes: readonly LaneProps[];
  readonly now: number;
};

async function unrun(input: SpecNextInput): Promise<boolean> {
  const { home, project, ticket, spec } = input;
  const started = await readStart({ home, project, ticket });
  return (
    started.kind === "record" &&
    needsDesignReview(spec.lane, input.lanes) &&
    (await loopRunning({ home, project })) === "none"
  );
}

async function reviewDue(input: SpecNextInput): Promise<boolean> {
  const { home, project, ticket, spec } = input;
  const events = await readRecords({ home, project, ticket });
  return (
    events.kind === "ok" &&
    designView({
      events: events.value,
      spec: spec.hash,
      read: { lane: spec.lane, planned: spec.planned },
      raised: "none",
      approvedAt: "",
      again: "",
      now: input.now,
    }).kind === "run"
  );
}

export async function specNext(input: SpecNextInput): Promise<string> {
  const { project } = input;
  return (await unrun(input)) && (await reviewDue(input))
    ? `next: agent-factory dispatch ${project} starts the design review; no orchestrator loop runs for ${project}`
    : "";
}
