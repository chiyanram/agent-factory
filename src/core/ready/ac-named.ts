// ac-named — every acceptance criterion has a test that names its id, AC-1 for the first, among the lines a run added
// to the project's test files. Pure: it reads a -U0 diff. A name counts with or without the dash and in any case
// (AC-2, ac_2, Ac2), never inside a longer word or number (AC-21 is not AC-2, BAC-2 is not AC-2).

import { matches } from "../lane.js";

type Walk = { readonly file: string; readonly hunk: boolean };

function header(w: Walk, line: string): Walk | "none" {
  if (line.startsWith("diff --git ")) {
    return { file: "", hunk: false };
  }
  if (line.startsWith("@@")) {
    return { ...w, hunk: true };
  }
  return !w.hunk && line.startsWith("+++ ") ? { ...w, file: line.replace(/^\+\+\+ (b\/)?/, "") } : "none";
}

function addedIn(w: Walk, line: string, testFiles: readonly string[]): boolean {
  return w.hunk && line.startsWith("+") && matches(w.file, testFiles);
}

export function addedTestLines(diff: string, testFiles: readonly string[]): readonly string[] {
  let w: Walk = { file: "", hunk: false };
  const added: string[] = [];
  for (const line of diff.split("\n")) {
    const next = header(w, line);
    if (next !== "none") {
      w = next;
    } else if (addedIn(w, line, testFiles)) {
      added.push(line.slice(1));
    }
  }
  return added;
}

function names(n: number, line: string): boolean {
  return new RegExp(`(?<![a-z0-9])ac[-_ ]?${n}(?![0-9])`, "i").test(line);
}

export function unnamed(criteria: readonly string[], lines: readonly string[]): readonly string[] {
  return criteria.flatMap((_, i) => (lines.some((l) => names(i + 1, l)) ? [] : [`AC-${i + 1}`]));
}

export function unnamedWhy(missing: readonly string[]): string {
  return [
    `no test the QA run added names ${missing.join(", ")}: each acceptance criterion needs a test with its id in`,
    "its name. A person decides: a waiver at this head with agent-factory waive lets the change on",
  ].join(" ");
}
