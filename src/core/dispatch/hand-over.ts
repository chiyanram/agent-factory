// hand-over — hands a ticket to a person. It adds the needs-human label, releases the claim, posts one note through
// the posting template and records "blocked". When a writer run died first, the writer's step keeps its work and pushes
// it before the note, and the note names the run folder and what was pushed (left.ts). A ticket with no open PR gets
// the "blocked" record only.

import { NEEDS_HUMAN } from "../finish.js";
import type { Done, Result } from "../forge/api.js";
import { leftNote, type KeptInput, type KeptRun } from "../left.js";
import type { Post } from "../post.js";
import { nextStep } from "./next-step.js";
import { at, number, say, where } from "./pass-ticket.js";
import { record, type RunFolder } from "./records.js";
import type { TicketState } from "./table.js";
import type { TickSetup } from "./tick.js";

function nextFields(why: string): Post["fields"] {
  const step = nextStep({ kind: "needs-human", why });
  return step === undefined ? [] : [{ label: "next", value: `a person ${step.does}` }];
}

async function handOver(
  setup: TickSetup,
  state: TicketState,
  why: string,
  told: () => Promise<Told> = async () => NOTHING_MORE,
): Promise<Done> {
  const n = number(state);
  if (n === "none") {
    return handOverUnchanged(setup, state, why);
  }
  const steps: readonly (() => Promise<Done>)[] = [
    () => setup.forge.addLabel({ number: n, label: NEEDS_HUMAN }),
    () => setup.forge.removeLabel({ number: n, label: setup.label }),
    async () => {
      const more = await told();
      const fields = [...more.fields, ...nextFields(why)];
      return say(setup, state, { seat: "coordinator", title: `blocked: ${why}`, fields, items: more.items });
    },
    () => record({ where: where(setup, state), event: { at: at(setup), kind: "blocked", why } }),
  ];
  for (const step of steps) {
    const done = await step();
    if (done.kind === "failed") {
      return done;
    }
  }
  return { kind: "ok" };
}

type Told = { readonly fields: Post["fields"]; readonly items: readonly string[] };
const NOTHING_MORE: Told = { fields: [], items: [] };

async function keptTold(setup: TickSetup, state: TicketState, run: RunFolder): Promise<Told> {
  const kept = await keptIn(setup, state, run);
  const folder = { label: "run folder", value: run.folder };
  if (kept.kind === "failed") {
    return { fields: [folder, { label: "push", value: `nothing pushed: ${kept.reason}` }], items: [] };
  }
  const note = leftNote(kept.value, kept.value.pushed);
  return { fields: [folder, ...note.fields], items: note.items };
}

function keptIn(setup: TickSetup, state: TicketState, run: RunFolder): Promise<Result<KeptRun>> {
  const step = setup.steps.writer;
  const keep = step.kind === "available" ? step.keep : undefined;
  return keep === undefined
    ? Promise.resolve({ kind: "failed", reason: "the writer's step cannot look into it" })
    : keep({ folder: run.folder, since: run.head, change: changeNow(state) });
}

function changeNow(state: TicketState): KeptInput["change"] {
  return state.change.kind === "open" ? { branch: state.change.line.branch, head: state.change.line.head } : "none";
}

export function handOverRun(
  setup: TickSetup,
  state: TicketState,
  why: string,
  run: RunFolder | undefined,
): Promise<Done> {
  return run === undefined
    ? handOver(setup, state, why)
    : handOver(setup, state, why, () => keptTold(setup, state, run));
}

function handOverUnchanged(setup: TickSetup, state: TicketState, why: string): Promise<Done> {
  return record({ where: where(setup, state), event: { at: at(setup), kind: "blocked", why } });
}
