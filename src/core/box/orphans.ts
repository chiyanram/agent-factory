// orphans — the vm runners a dead run left. A run that dies with its process (a crash, an upgrade, a reboot) never
// stops its box, and the box's own Docker engine, its Gradle daemons and its test containers keep their memory. So when
// the orchestrator starts it lists every container that carries the run label (vm-plan.ts), asks whether the process
// its run id names is alive (lock.ts tokenHolder), and removes each one whose run is not, with its volumes, saying
// what it removed. A container with no run label is never listed, and a line with no run id is never read, so a
// container the factory did not start is never touched. A box whose run is alive, in this process or another, is
// left. Nothing here throws: a docker that does not answer removes nothing and says so.

import type { Docker } from "./vm.js";
import { LISTED_ARGS, readListed, readRemoved, removeArgs, type Listed } from "./vm-plan.js";

export type Alive = (run: string) => Promise<boolean>;

export type Orphans = {
  readonly docker: Docker;
  readonly alive: Alive;
  readonly log: (line: string) => void;
};

const named = (box: Listed): string =>
  `the orphan runner ${box.name} (project ${box.labels.project}, ticket ${box.labels.ticket})`;

async function remove(input: Orphans, box: Listed): Promise<void> {
  const { docker, log } = input;
  const exit = await docker.run({ bin: docker.bin, args: removeArgs(box.name), stdin: "", env: docker.env });
  const removed = readRemoved(exit);
  log(
    removed.kind === "ok"
      ? `removed ${named(box)}: the run that started it (${box.run}) is gone`
      : `could not remove ${named(box)}: ${removed.reason}`,
  );
}

export async function removeOrphans(input: Orphans): Promise<void> {
  const { docker } = input;
  const listed = await docker.run({ bin: docker.bin, args: LISTED_ARGS, stdin: "", env: docker.env });
  if (listed.code !== 0) {
    input.log(`orphan runners not removed: docker ps: ${listed.stderr.trim()}`);
    return;
  }
  for (const box of readListed(listed.stdout)) {
    if (!(await input.alive(box.run))) {
      await remove(input, box);
    }
  }
}
