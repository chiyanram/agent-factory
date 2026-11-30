// seen — the record lines a pass reads back from the factory's own notes on the change. The git host can create a
// note and still answer with a 5xx or a timeout; the post then fails, its line is never written, and the next pass
// would post the same note again. So before it decides, a pass looks for its own earlier note: the shared copy of the
// approval, posted at or after the approval, and the ping for the writer's head. Each one found with no line beside it
// gives that line, the pass decides from the records with it, and the pass writes it. Only a note from the identity
// the factory posts with counts (poll.ts keeps those), because anyone who can comment can type the same words.

import type { ApprovalRecord } from "../approval.js";
import type { Note } from "../notes.js";
import { renderPost } from "../post.js";
import type { Event } from "./event.js";
import { approvalKey, legacyKey, sharedNote } from "./shared.js";

export function readyLead(head: string): string {
  return `ready for you at ${head.slice(0, 8)}: the gate is green`;
}

function firstLine(body: string): string {
  return (body.split(/\r?\n/, 1)[0] ?? "").trim();
}

function foundAt(ours: readonly Note[], lead: string, since: string): string {
  const after = Date.parse(since);
  const note = ours.find((n) => firstLine(n.body).startsWith(lead) && !(Date.parse(n.at) < after));
  return note === undefined ? "" : note.at;
}

function sharedSeen(events: readonly Event[], ours: readonly Note[], approved: ApprovalRecord | "none"): Event[] {
  if (approved === "none") {
    return [];
  }
  const keys = new Set([approvalKey(approved), legacyKey(approved)]);
  const rendered = renderPost(sharedNote(approved));
  if (events.some((e) => e.kind === "shared" && keys.has(e.approval)) || rendered.kind !== "ok") {
    return [];
  }
  const at = foundAt(ours, firstLine(rendered.text), approved.at);
  return at === "" ? [] : [{ at, kind: "shared", approval: approvalKey(approved) }];
}

function pingedSeen(events: readonly Event[], ours: readonly Note[], head: string): Event[] {
  if (head === "" || events.some((e) => e.kind === "pinged" && e.head === head)) {
    return [];
  }
  const at = foundAt(ours, `[coordinator] ${readyLead(head)}`, "");
  return at === "" ? [] : [{ at, kind: "pinged", head }];
}

export function seenLines(input: {
  readonly events: readonly Event[];
  readonly ours: readonly Note[];
  readonly approved: ApprovalRecord | "none";
  readonly head: string;
}): readonly Event[] {
  const { events, ours } = input;
  return [...sharedSeen(events, ours, input.approved), ...pingedSeen(events, ours, input.head)];
}
