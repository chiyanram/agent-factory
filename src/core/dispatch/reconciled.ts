// reconciled — whether a pass leaves a ticket out of its list because the merge is recorded. A ticket's START and
// approval files stay after its merge, so without this the list only grows and every pass reads every merged
// ticket's files again. A ticket is left out when its run records hold a merged line and neither its START nor its
// approval is newer than that merge: a newer one starts a new build. The pass asks only about a ticket the git host
// lists no change for (state.ts), so a merged change that still carries the claim stays in until reconcile takes the
// claim off. A file it cannot read keeps the ticket in, so the pass reports it.

import { readApproval } from "../approval.js";
import { readStart } from "../start.js";
import { readRecords, type Event, type Where } from "./records.js";

type Merged = Extract<Event, { readonly kind: "merged" }>;

async function mergedAt(where: Where): Promise<number | "none"> {
  const events = await readRecords(where, { warn: () => undefined });
  const merge = events.kind === "ok" ? events.value.findLast((e): e is Merged => e.kind === "merged") : undefined;
  return merge === undefined ? "none" : Date.parse(merge.at);
}

export async function reconciled(where: Where): Promise<boolean> {
  const merged = await mergedAt(where);
  if (merged === "none") {
    return false;
  }
  const said = [await readStart(where), await readApproval(where)];
  return said.every((s) => s.kind === "missing" || (s.kind === "record" && Date.parse(s.record.at) <= merged));
}
