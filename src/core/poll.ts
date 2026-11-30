// poll — one record of facts per open change, read from the forge as it is now (#36, #102). The dispatcher (#103)
// decides; poll only reports. It keeps no state between runs, so a restart loses nothing (ADR-0002).
//
//   !12 head=1a2b3c4d draft=yes claimed=no pipeline=success needs_human=no stop=no asks=0 conflict=no
//   !9 merged claimed=yes
//
//   claimed      the change carries the claim label (FACTORY_CLAIM_LABEL, default agent::claimed)
//   pipeline     the head's pipeline: success, failed, running, canceled, skipped, manual, none, or unknown:<what the
//                forge said> (#124)
//   needs_human  the change carries needs-human
//   stop         the time of a maintainer's last "/stop" (a note whose first line is exactly that), in ISO 8601 UTC,
//                else no; "undated" when its time does not parse. The dispatcher holds the change while that stop is
//                newer than the ticket's START (tiny) or local approval, so a new START or approval lifts it.
//   asks         [coordinator] OPEN: and [writer] OPEN: notes with no note from a project member after them (#128)
//   malformed_asks  shown only when an open ask is malformed: a round whose items do not match its title (#517)
//   conflict     yes when the change does not merge into its target as it stands, no when it does, unknown while the
//                git host has not checked it yet (#103)
//
// Not printed: the notes the factory's own login wrote (ours), so a pass finds a note it posted but never heard back
// about (dispatch/seen.ts).
//
// There is no approved field: an approval is a local permission (`agent-factory approve`, ADR-0012 S1), never a note.
// Who wrote a note is told by notes.ts: the factory's login AND a seat prefix make an agent note; everything else is a
// person's. A project member is a GitLab Developer or more, or a GitHub collaborator with write access; a maintainer is
// a GitLab Maintainer or more, or a GitHub collaborator with write access. A bot account is neither, whatever its
// access: a CI bot's note never answers an ask, and its "/stop" never stops. Only the PR's conversation is read, not
// review comments or review bodies.

import type { Answer } from "./answers.js";
import { classify, lastAnswers, malformedAsks, openAsks, type Note, type Readers } from "./notes.js";
import type { Quarantined } from "./process/quarantine.js";
import type { Result } from "./forge/api.js";
import type { Changes, Forge, Mergeable, OpenChange, Person, Pipeline } from "./forge/types.js";

export type Stop =
  | { readonly kind: "none" }
  | { readonly kind: "stopped"; readonly at: string }
  | { readonly kind: "undated" };

export type OpenLine = {
  readonly kind: "open";
  readonly number: number;
  readonly branch: string;
  readonly fork: boolean;
  readonly lastNoteAt: string;
  readonly head: string;
  readonly draft: boolean;
  readonly claimed: boolean;
  readonly pipeline: Pipeline;
  readonly needsHuman: boolean;
  readonly stop: Stop;
  readonly asks: number;
  readonly malformed?: number;
  readonly answers?: readonly Answer[];
  readonly mergeable: Mergeable;
  readonly quarantined?: readonly Quarantined[];
  readonly ours?: readonly Note[];
};

export type MergedLine = {
  readonly kind: "merged";
  readonly number: number;
  readonly branch: string;
  readonly fork: boolean;
};

export type PollLine = OpenLine | MergedLine;

export const DEFAULT_CLAIM_LABEL = "agent::claimed";

function names(team: readonly Person[], keep: (p: Person) => boolean): ReadonlySet<string> {
  return new Set(team.filter(keep).map((p) => p.name.toLowerCase()));
}

function instant(at: string): number {
  const time = Date.parse(at);
  return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time;
}

function firstLine(body: string): string {
  return (body.split(/\r?\n/, 1)[0] ?? "").trim();
}

export function stop(input: {
  readonly comments: readonly Note[];
  readonly readers: Readers;
  readonly maintainers: ReadonlySet<string>;
}): Stop {
  const stops = input.comments.filter(
    (note) =>
      firstLine(note.body) === "/stop" &&
      input.maintainers.has(note.author.name.toLowerCase()) &&
      classify({ note, readers: input.readers }).kind === "person",
  );
  const last = stops.reduce<Note | "none">(
    (best, note) => (best === "none" || instant(note.at) >= instant(best.at) ? note : best),
    "none",
  );
  if (last === "none") {
    return { kind: "none" };
  }
  const time = instant(last.at);
  return Number.isFinite(time) ? { kind: "stopped", at: new Date(time).toISOString() } : { kind: "undated" };
}

function answersField(answers: readonly Answer[]): { readonly answers?: readonly Answer[] } {
  return answers.length === 0 ? {} : { answers };
}

function oursField(comments: readonly Note[], factory: string): { readonly ours?: readonly Note[] } {
  const ours = comments.filter((c) => c.author.name.toLowerCase() === factory.toLowerCase());
  return ours.length === 0 ? {} : { ours };
}

function openLine(change: OpenChange, label: string, readers: Readers, maintainers: ReadonlySet<string>): OpenLine {
  return {
    kind: "open",
    number: change.number,
    branch: change.branch,
    fork: change.fork,
    lastNoteAt: change.comments.reduce((last, c) => (Date.parse(c.at) > Date.parse(last || "0") ? c.at : last), ""),
    head: change.head,
    draft: change.draft,
    claimed: change.labels.includes(label),
    pipeline: change.pipeline,
    needsHuman: change.labels.includes("needs-human"),
    stop: stop({ comments: change.comments, readers, maintainers }),
    asks: openAsks({ notes: change.comments, readers }),
    ...malformedField(malformedAsks({ notes: change.comments, readers })),
    ...answersField(lastAnswers({ notes: change.comments, readers })),
    ...oursField(change.comments, readers.factory),
    mergeable: change.mergeable,
  };
}

export function decide(input: {
  readonly changes: Changes;
  readonly label: string;
  readonly factory: string;
}): readonly PollLine[] {
  const { changes, label } = input;
  const readers: Readers = {
    factory: input.factory,
    members: names(changes.team, (p) => !p.bot && p.level !== "guest"),
  };
  const maintainers = names(changes.team, (p) => !p.bot && p.level === "maintainer");
  const lines: PollLine[] = [
    ...changes.open.map((c) => openLine(c, label, readers, maintainers)),
    ...changes.merged.map((m): MergedLine => ({ kind: "merged", number: m.number, branch: m.branch, fork: m.fork })),
  ];
  return lines.sort((a, b) => a.number - b.number);
}

function yn(value: boolean): string {
  return value ? "yes" : "no";
}

function pipelineWord(p: Pipeline): string {
  return p.kind === "unknown" ? `unknown:${p.raw.replace(/[^A-Za-z0-9_]/g, "_")}` : p.kind;
}

const CONFLICT_WORD: Readonly<Record<Mergeable, string>> = { conflict: "yes", clean: "no", unknown: "unknown" };

export function format(input: { readonly line: PollLine; readonly mark: string }): string {
  const { line, mark } = input;
  if (line.kind === "merged") {
    return `${mark}${line.number} merged claimed=yes`;
  }
  const stopped = line.stop.kind === "stopped" ? line.stop.at : line.stop.kind === "undated" ? "undated" : "no";
  return (
    `${mark}${line.number} head=${line.head.slice(0, 8)} draft=${yn(line.draft)} claimed=${yn(line.claimed)}` +
    ` pipeline=${pipelineWord(line.pipeline)} needs_human=${yn(line.needsHuman)} stop=${stopped} asks=${line.asks}` +
    ` conflict=${CONFLICT_WORD[line.mergeable]}${malformedWord(line.malformed)}`
  );
}

function malformedField(n: number): { readonly malformed?: number } {
  return n === 0 ? {} : { malformed: n };
}

function malformedWord(n: number | undefined): string {
  return n === undefined ? "" : ` malformed_asks=${n} (an OPEN round whose items do not match its title: delete it)`;
}

export async function poll(input: {
  readonly forge: Forge;
  readonly label: string;
}): Promise<Result<readonly PollLine[]>> {
  const me = await input.forge.me();
  if (me.kind === "failed") {
    return me;
  }
  const changes = await input.forge.changes({ label: input.label });
  if (changes.kind === "failed") {
    return changes;
  }
  return { kind: "ok", value: decide({ changes: changes.value, label: input.label, factory: me.value }) };
}
