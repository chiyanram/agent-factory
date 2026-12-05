// wake — a door ends a service loop's wait early. A loop run as a service (orchestrator-loop.ts) sleeps the poll
// interval while only a person can act; a person's word at a door (a START, an approval) should not wait that long.
// The door writes <home>/runs/<project>/loop.wake; the sleeping loop tries to remove the file every WAKE_STEP_MS, and
// when there was one to remove it runs its next pass at once. A file, not a signal: every door that can write the
// project's run folder wakes the loop, and nothing depends on which process holds it. The file says nothing: the pass
// that follows reads the records and the git host as every pass does, so a wake nobody meant costs one pass and starts
// nothing by itself (P8).
//
// Only a removed file wakes. A wake file the loop cannot remove (it is a folder, the run folder is read-only) wakes
// nobody, so it can never turn every wait into no wait (P7). A door that cannot write the file says nothing either:
// the loop reads the person's word on its next pass anyway.
//
// A firm wait is never ended early: the wait after a failed pass and the wait for the git host's rate limit protect
// what is outside the factory, and a person's word does not change them. A loop that does not run as a service never
// looks for the file. Every loop removes it before each pass, whose reads cover every word typed before it, and when
// it ends.

import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const LOOP_WAKE_FILE = "loop.wake";
export const WAKE_STEP_MS = 2000;

type Where = { readonly home: string; readonly project: string };
type Timer = (ms: number) => Promise<void>;

export type Rest = (ms: number, firm: boolean) => Promise<void>;

export function wakeFile(home: string, project: string): string {
  return join(home, "runs", project, LOOP_WAKE_FILE);
}

export async function wake(where: Where): Promise<void> {
  const folder = join(where.home, "runs", where.project);
  await mkdir(folder, { recursive: true, mode: 0o700 })
    .then(() => writeFile(wakeFile(where.home, where.project), "", { mode: 0o600 }))
    .catch(() => undefined);
}

async function removed(where: Where): Promise<boolean> {
  return rm(wakeFile(where.home, where.project)).then(
    () => true,
    () => false,
  );
}

export async function clearWake(where: Where): Promise<void> {
  await removed(where);
}

export async function sleepOrWake(
  input: Where & { readonly ms: number; readonly sleep: Timer },
): Promise<"slept" | "woken"> {
  let left = input.ms;
  while (left > 0) {
    if (await removed(input)) {
      return "woken";
    }
    const step = Math.min(WAKE_STEP_MS, left);
    await input.sleep(step);
    left -= step;
  }
  return (await removed(input)) ? "woken" : "slept";
}

export function sleeper(input: Where & { readonly service: boolean; readonly timer: Timer }): Rest {
  return async (ms, firm) => {
    if (input.service && !firm) {
      await sleepOrWake({ home: input.home, project: input.project, ms, sleep: input.timer });
      return;
    }
    await input.timer(ms);
  };
}
