// pass-ticket — how one pass reaches one ticket: its PR number, a note on that PR, the folder of its records, and the
// pass's clock. tick.ts and the files beside it all use these. They live apart from tick.ts because a file that
// imported a value from tick.ts, which imports it back, would make an import cycle.

import type { Done } from "../forge/api.js";
import type { Post } from "../post.js";
import type { TicketState } from "./table.js";
import type { TickSetup } from "./tick.js";

export function number(state: TicketState): number | "none" {
  return state.change.kind === "open" || state.change.kind === "merged" ? state.change.line.number : "none";
}

export async function say(setup: TickSetup, state: TicketState, post: Post): Promise<Done> {
  const n = number(state);
  return n === "none" ? { kind: "ok" } : setup.forge.note({ number: n, post });
}

export function where(
  setup: TickSetup,
  state: TicketState,
): { readonly home: string; readonly project: string; readonly ticket: string } {
  return { home: setup.home, project: setup.project, ticket: state.ticket };
}

export function at(setup: TickSetup): string {
  return new Date(setup.now()).toISOString();
}
