// last-run — the last implementer run's own report on this change, handed to a rework, CI or merge run after its task
// in .factory/task.md (step.ts). A fresh run does not know why the last run built what it built, so it could undo a
// choice made on purpose. The host hands it the last writer run on the ticket that ended done in an implementer mode:
// its approach and open items, from its run record, and its PR body, kept with its head (host-post.ts), each in a data
// fence. Never an older run's and never a transcript. The review gets none of it: the reviewer reads the change cold.
// The records are scrubbed when written, and a PR body that held a model token was never kept (secret-scan.ts); a part
// that still holds a model token's shape is left out, and the task says so without the text. A record it cannot read
// hands over no report and stops nothing.

import { readRecords, type Event, type Where } from "../dispatch/records.js";
import { readKept } from "../kept.js";
import { dataFence } from "../review/fence.js";
import { scanText } from "../secret-scan.js";
import { PR_BODY_KEPT } from "./host-post.js";
import { cut } from "./task.js";

export const LAST_RUN_CHARS = 10_000;
export const LAST_RUN_HEADING = "# The last run's own report";
export const TOKEN_LEFT_OUT = "(left out: it holds a model token's shape)";

const IMPLEMENTER_MODES: ReadonlySet<string> = new Set(["fix", "rework", "ci", "rebase"]);

type Ended = Extract<Event, { readonly kind: "writer-ended" }>;

export type LastRunAt = Where & { readonly recordsDir: string; readonly change: number };

function lastDone(events: readonly Event[]): Ended | undefined {
  return events.findLast(
    (e): e is Ended => e.kind === "writer-ended" && e.outcome === "done" && IMPLEMENTER_MODES.has(e.mode),
  );
}

function part(title: string, text: string | undefined): readonly string[] {
  if (text === undefined || text.trim() === "") {
    return [];
  }
  const held = scanText(text, title, []).some((f) => f.rung === "enforce");
  return [held ? `\n### ${title}\n\n${TOKEN_LEFT_OUT}\n` : dataFence({ title, text })];
}

function openList(open: readonly string[] | undefined): string | undefined {
  return open === undefined ? undefined : open.map((o) => `- ${o}`).join("\n");
}

function parts(ended: Ended, pr: string | undefined): readonly string[] {
  return [
    ...part("why the last run built it this way", ended.approach),
    ...part("what the last run left open", openList(ended.open)),
    ...part("the last run's PR body, .factory/pr.md", pr),
  ];
}

function heading(head: string): string {
  return [
    LAST_RUN_HEADING,
    "",
    `The last implementer run on this change ended done at ${head.slice(0, 8)}. This is what it wrote about its own work. Read it so you do not undo a choice it made on purpose; your task and the spec come first.`,
  ].join("\n");
}

async function prBody(at: LastRunAt, head: string): Promise<string | undefined> {
  const kept = await readKept({ recordsDir: at.recordsDir, change: at.change, head }, PR_BODY_KEPT);
  return kept.kind === "ok" ? kept.value : undefined;
}

export async function lastRunText(at: LastRunAt): Promise<string> {
  const events = await readRecords(at, { warn: () => undefined });
  const ended = events.kind === "ok" ? lastDone(events.value) : undefined;
  if (ended === undefined) {
    return "";
  }
  const fenced = parts(ended, await prBody(at, ended.head));
  return fenced.length === 0 ? "" : cut([heading(ended.head), ...fenced].join("\n"), LAST_RUN_CHARS);
}
