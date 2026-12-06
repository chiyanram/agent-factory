// rerun-note — the ready check's re-run of each evidence row, beside the result the writer claimed (#430). The writer's
// "done" note holds the claim (finish.ts); this note, posted on each head the rows ran at, holds what the host saw when
// it ran the same command again in a fresh box, so a person reads both side by side. A row a forge-ci gate leaves to
// CI (ci-rows.ts) reads "proven by CI". Model text is data: the post template cleans every item.

import type { Post } from "../post.js";
import type { Evidence } from "../report.js";
import { tailOf } from "../kept.js";
import { rowLine, type Row } from "./boxrun.js";
import { ranRow, type Rerun } from "./ci-rows.js";

function printedLast(row: Row): string {
  if (row.ran.kind !== "exited") {
    return "";
  }
  const out = tailOf(row.ran.stdout).split("\n").at(-1) ?? "";
  return out !== "" ? out : (tailOf(row.ran.stderr).split("\n").at(-1) ?? "");
}

function lastLine(rerun: Rerun | undefined): string {
  const row = ranRow(rerun);
  return row === "none" ? "" : printedLast(row);
}

function ranLine(rerun: Rerun | undefined): string {
  if (rerun === "ci") {
    return "proven by CI";
  }
  const row = ranRow(rerun);
  return row === "none" ? "did not run" : rowLine(row);
}

function rowItem(e: Evidence, rerun: Rerun | undefined): string {
  const ran = ranLine(rerun);
  const said = lastLine(rerun);
  return `${e.criterion} · claimed: ${e.result} · re-run: ${ran}${said === "" ? "" : ` · ${said}`}`;
}

function outcome(reruns: readonly Rerun[], passed: boolean): string {
  if (!passed) {
    return "a row failed when run again";
  }
  return reruns.includes("ci") ? "the rows run here passed; CI proves the rest" : "every row ran again and passed";
}

export function rerunPost(
  head: string,
  evidence: readonly Evidence[],
  reruns: readonly Rerun[],
  passed: boolean,
): Post {
  return {
    seat: "coordinator",
    title: `ready check at ${head.slice(0, 12)}: ${outcome(reruns, passed)}`,
    fields: [],
    items: evidence.map((e, i) => rowItem(e, reruns[i])),
  };
}
