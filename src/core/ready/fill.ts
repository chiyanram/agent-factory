// fill — the setup step that fills a project's dependency cache (ADR-0034): `agent-factory box cache <project>` by
// hand, and a pass at its start when the cache's key changed (dispatch/tick.ts). The caller holds the project's pass
// lock; this step takes the machine's heavy-run slot (dispatch/heavy.ts), since a fill builds as a ready check does.
//
//   1 the default branch is fetched into the clone through hostGit, and the key is made from the project file's cache
//     section, the box image and the git blob of each key file at its head (box/cache.ts). A refresh whose key is the
//     current fill's stops here
//   2 the tree at that head is copied into box-XXXXXX in <home>/box-runs (code.ts), as a ready check's is
//   3 a new fill folder is made from the current one, and a box starts on the project's egress proxy with that fill
//     mounted read-write (box/cache-plan.ts) and the copy as its worktree
//   4 each warm command runs, with no shell and the ready check's time limit, then each image is pulled and saved as a
//     tar in the fill; the first that does not exit 0 ends the fill
//   5 the box stops and the copy goes; a fill that ran clean is finished and becomes current, any other is removed and
//     its key kept as failed, so a pass tries it again only once the key changes; by hand it always runs
//
// The box has the network a run has, no more: the egress allowlist names the registries and the image hosts.

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fillImage } from "../box/cache-plan.js";
import {
  cacheKey,
  dropFill,
  failedKey,
  finishFill,
  markFailed,
  newFill,
  readCacheConfig,
  readStamp,
  type CacheConfig,
} from "../box/cache.js";
import type { Command, Ran, Session } from "../box/types.js";
import { machineSlot } from "../dispatch/heavy.js";
import type { Result } from "../forge/api.js";
import { hostGit } from "../git.js";
import type { Argv } from "../project.js";
import { copyCode } from "../review/code.js";
import { attempt } from "../review/safe.js";
import { BOX_FOLDER, startBox, type BoxSetup } from "./boxrun.js";

export const CACHE_BASE_REF = "refs/factory/cache-base";
export const CACHE_TICKET = "cache";
const MOST_REASON_CHARS = 2_000;

export type FillInput = {
  readonly home: string;
  readonly setup: BoxSetup;
  readonly root: string;
  readonly config: CacheConfig;
  readonly base: string;
  readonly timeoutSeconds: number;
  readonly now: () => number;
};

export type Refreshed =
  | { readonly kind: "fresh" | "held"; readonly key: string }
  | { readonly kind: "filled"; readonly key: string; readonly dir: string; readonly images: number };

type Head = { readonly sha: string; readonly key: string };

function git(setup: BoxSetup, args: readonly string[]) {
  return hostGit({ args, repo: { kind: "repo", path: setup.repo }, env: setup.env, stdin: { kind: "none" } });
}

async function blobOf(setup: BoxSetup, sha: string, path: string): Promise<string> {
  const ran = await git(setup, ["rev-parse", "--verify", "--quiet", `${sha}:${path}`]);
  return ran.kind === "ok" ? ran.stdout.trim() : "none";
}

async function headOf(input: FillInput): Promise<Result<Head>> {
  const fetched = await git(input.setup, ["fetch", "-q", "origin", `+refs/heads/${input.base}:${CACHE_BASE_REF}`]);
  const tip = fetched.kind === "ok" ? await git(input.setup, ["rev-parse", CACHE_BASE_REF]) : fetched;
  if (tip.kind !== "ok") {
    return { kind: "failed", reason: `cannot fetch the default branch ${input.base} for the cache` };
  }
  const sha = tip.stdout.trim();
  const blobs: string[] = [];
  for (const path of input.config.keyFiles) {
    blobs.push(`${path}=${await blobOf(input.setup, sha, path)}`);
  }
  const image = input.setup.image.kind === "pinned" ? input.setup.image.ref : "none";
  return { kind: "ok", value: { sha, key: cacheKey({ config: input.config, image, blobs }) } };
}

export function fillCommands(config: CacheConfig): readonly Argv[] {
  return [
    ...config.warm,
    ...config.images.flatMap((ref, i): Argv[] => [
      ["docker", "pull", ref],
      ["docker", "save", "--output", fillImage(i), ref],
    ]),
  ];
}

function ranWhy(argv: Argv, ran: Ran): string {
  const what = argv.join(" ");
  const tail = (text: string): string => text.trim().slice(-MOST_REASON_CHARS);
  const said: Readonly<Record<Ran["kind"], () => string>> = {
    exited: () => (ran.kind === "exited" ? `${what} exited ${ran.code}: ${tail(ran.stderr)}` : ""),
    timedOut: () => `${what} ran out of time`,
    oomKilled: () => `${what} went over the box's memory cap`,
    failed: () => (ran.kind === "failed" ? `the box could not run ${what}: ${ran.reason}` : ""),
  };
  return said[ran.kind]();
}

async function runAll(input: FillInput, session: Session): Promise<Result<void>> {
  for (const argv of fillCommands(input.config)) {
    const command: Command = { argv, stdin: { kind: "none" }, timeoutSeconds: input.timeoutSeconds, keep: "tail" };
    const ran = await input.setup.box.run({ session, command });
    if (ran.kind !== "exited" || ran.code !== 0) {
      return { kind: "failed", reason: `the cache fill stopped: ${ranWhy(argv, ran)}` };
    }
  }
  return { kind: "ok", value: undefined };
}

async function inBox(input: FillInput, code: string, dir: string): Promise<Result<void>> {
  const spec = { ticket: CACHE_TICKET, worktree: code, readOnly: [], env: {}, cache: { kind: "fill", dir } as const };
  const session = await startBox(input.setup, spec);
  if (session.kind === "failed") {
    return session;
  }
  const ran = await runAll(input, session.value);
  const stopped = await input.setup.box.stop(session.value);
  return stopped.kind === "ok" ? ran : { kind: "failed", reason: `the box did not stop: ${stopped.reason}` };
}

async function filledIn(input: FillInput, head: Head, work: string): Promise<Result<Refreshed>> {
  const code = join(work, "code");
  const copied = await copyCode({
    repo: input.setup.repo,
    sha: head.sha,
    into: code,
    env: input.setup.env,
    prune: "none",
  });
  const made = copied.kind === "ok" ? await newFill(input.root, input.now()) : copied;
  if (made.kind === "failed") {
    return made;
  }
  const ran = await inBox(input, code, made.value);
  const stamp = { key: head.key, filledAt: new Date(input.now()).toISOString(), images: input.config.images };
  const done = ran.kind === "ok" ? await finishFill({ root: input.root, dir: made.value, stamp }) : ran;
  if (done.kind === "failed") {
    await dropFill(made.value);
    return done;
  }
  return { kind: "ok", value: { kind: "filled", key: head.key, dir: done.value, images: input.config.images.length } };
}

async function filled(input: FillInput, head: Head): Promise<Result<Refreshed>> {
  const work = await attempt(async () => {
    await mkdir(input.setup.runsDir, { recursive: true, mode: 0o700 });
    return mkdtemp(join(input.setup.runsDir, BOX_FOLDER));
  }, `cannot make a folder in ${input.setup.runsDir}`);
  if (work.kind === "failed") {
    return work;
  }
  const result = await filledIn(input, head, work.value);
  await rm(work.value, { recursive: true, force: true }).catch(() => undefined);
  return result;
}

async function slotted(input: FillInput, head: Head): Promise<Result<Refreshed>> {
  const slot = await machineSlot(input.home);
  if (slot.kind === "busy") {
    return { kind: "failed", reason: `the cache fill waits: ${slot.reason}` };
  }
  try {
    const result = await filled(input, head);
    if (result.kind === "failed") {
      await markFailed(input.root, head.key);
    }
    return result;
  } finally {
    await slot.release();
  }
}

async function skipped(input: FillInput, key: string): Promise<Refreshed | undefined> {
  const stamp = await readStamp(input.root);
  if (stamp?.key === key) {
    return { kind: "fresh", key };
  }
  return (await failedKey(input.root)) === key ? { kind: "held", key } : undefined;
}

export async function refreshCache(input: FillInput, force: boolean): Promise<Result<Refreshed>> {
  const head = await headOf(input);
  if (head.kind === "failed") {
    return head;
  }
  const skip = force ? undefined : await skipped(input, head.value.key);
  return skip === undefined ? slotted(input, head.value) : { kind: "ok", value: skip };
}

export function refreshedLine(project: string, r: Refreshed): string {
  const key = r.key.slice(0, 12);
  if (r.kind === "filled") {
    return `cache ${project}: filled ${r.dir} (key ${key}, ${r.images} images)`;
  }
  return r.kind === "fresh"
    ? `cache ${project}: current fill matches key ${key}; nothing to fill`
    : `cache ${project}: the last fill for key ${key} failed; fix cache.warm, or run agent-factory box cache by hand`;
}

export type PassRefresh = {
  readonly home: string;
  readonly project: string;
  readonly setup: BoxSetup;
  readonly timeoutSeconds: number;
  readonly defaultBranch: () => Promise<Result<string>>;
  readonly log: (line: string) => void;
  readonly now: () => number;
};

type Said = { readonly kind: "quiet" } | { readonly kind: "line"; readonly line: string };

const QUIET: Said = { kind: "quiet" };

function notFilled(project: string, reason: string): Said {
  return { kind: "line", line: `cache ${project}: not filled, runs use the last fill: ${reason}` };
}

type Read = { readonly kind: "ok"; readonly value: readonly [CacheConfig, string] } | Said;

async function configAndBase(input: PassRefresh): Promise<Read> {
  const config = await readCacheConfig({ home: input.home, project: input.project, env: input.setup.env });
  if (config.kind !== "ok") {
    return config.kind === "none" ? QUIET : notFilled(input.project, config.reason);
  }
  const base = await input.defaultBranch();
  return base.kind === "ok"
    ? { kind: "ok", value: [config.value, base.value] }
    : notFilled(input.project, `no default branch: ${base.reason}`);
}

async function refreshAtPass(input: PassRefresh, root: string): Promise<Said> {
  const read = await configAndBase(input);
  if (read.kind !== "ok") {
    return read;
  }
  const [config, base] = read.value;
  const refreshed = await refreshCache({ ...input, root, config, base }, false);
  if (refreshed.kind === "failed") {
    return notFilled(input.project, refreshed.reason);
  }
  return refreshed.value.kind === "filled"
    ? { kind: "line", line: refreshedLine(input.project, refreshed.value) }
    : QUIET;
}

export function passRefresh(input: PassRefresh): (() => Promise<void>) | undefined {
  const root = input.setup.cache;
  return root === undefined
    ? undefined
    : async () => {
        const said = await refreshAtPass(input, root);
        if (said.kind === "line") {
          input.log(said.line);
        }
      };
}
