// heavy — at most one heavy run per machine: an implementer run, which builds and tests in its box, a ready check and a
// local verifier, which run the build again. Two at once on one machine can together pass the machine's memory even
// when each stays under its box's cap (box/limits.ts), so a pass takes the machine's heavy-run slot before it starts
// one, and holds it until the run ends. A review or a design run builds nothing and takes no slot.
//
// The slot is src/core/lock.ts's lock at <home>/heavy.lock, one for every project and every pass on this machine,
// with a dead holder's lock taken over as the pass lock is. While another process holds it, the pass starts no heavy
// run and writes no record: the table decides the ticket the same way on the next pass, and the loop waits its poll
// interval, since the slot frees itself and no person has to act. The orchestrator's start takes the same slot to
// remove the run folders a dead heavy run left (sweep.ts), since while it holds the slot no heavy run is using one.

import { join } from "node:path";
import { takeLock, type HeldLock } from "../lock.js";
import type { Action } from "./table.js";

export const HEAVY: ReadonlySet<Action["kind"]> = new Set(["writer", "ready", "verify"]);

export const HEAVY_LOCK = "heavy.lock";

export type Slot = HeldLock | { readonly kind: "busy"; readonly reason: string };

const FREE: HeldLock = { kind: "held", release: async () => undefined };

export async function heavySlot(home: string, kind: Action["kind"]): Promise<Slot> {
  return HEAVY.has(kind) ? machineSlot(home) : FREE;
}

export async function machineSlot(home: string): Promise<Slot> {
  const taken = await takeLock(join(home, HEAVY_LOCK));
  if (taken.kind !== "busy") {
    return taken.kind === "held" ? taken : { kind: "busy", reason: `the heavy-run slot: ${taken.reason}` };
  }
  return {
    kind: "busy",
    reason:
      taken.holder.kind === "alive"
        ? `another heavy run (pid ${taken.holder.pid}) is running on this machine`
        : `another heavy run holds ${join(home, HEAVY_LOCK)}`,
  };
}
