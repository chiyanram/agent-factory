// pass-lock — the project's lock, which keeps two passes, or two orchestrator loops, from running at once on one
// project. `egress check` takes the pass lock too, because it may replace the proxy a pass's box runs on. It takes src/core/lock.ts's lock at runs/<project>/<guard file> (.lock for a pass) and, when another
// process holds it, says which one is busy: the holder's pid while it is alive, else the lock's path.

import { join } from "node:path";
import { takeLock } from "../lock.js";

type Lock =
  | { readonly kind: "held"; readonly release: () => Promise<void> }
  | { readonly kind: "busy"; readonly reason: string };

export type Guard = { readonly file: string; readonly what: string };
export const PASS_GUARD: Guard = { file: ".lock", what: "pass or egress check" };

export async function lock(input: {
  readonly home: string;
  readonly project: string;
  readonly guard?: Guard;
}): Promise<Lock> {
  const guard = input.guard ?? PASS_GUARD;
  const lockPath = join(input.home, "runs", input.project, guard.file);
  const taken = await takeLock(lockPath);
  if (taken.kind === "held") {
    return taken;
  }
  if (taken.kind === "failed") {
    return { kind: "busy", reason: taken.reason };
  }
  return {
    kind: "busy",
    reason:
      taken.holder.kind === "alive"
        ? `another ${guard.what} (pid ${taken.holder.pid}) is running for ${input.project}`
        : `another ${guard.what} holds ${lockPath}`,
  };
}
