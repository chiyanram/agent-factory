// approval-reach — whether the coordinator's OS user can write the approvals (ADR-0012 S1, S2; ADR-0032 V2). On a host
// where the coordinator runs as one OS user and the orchestrator as the factory user, an approval is a file under
// <home>/approvals that only the factory user may write: a user who can write one, or make or move a folder on its
// path, can approve for a person. coordinator.user names that OS user; the orchestrator checks before it starts, and
// setup status shows the same check.
//
// It reads the user's uid and groups with `id`, then walks every folder from / down to the approvals folder, as
// written and as resolved (a link on the path leads to folders of its own), and every folder and record inside it.
// The user reaches one when it is root, owns it, or may write it through its group or the others bits. A folder above
// the approvals counts only when it is not sticky, since in a sticky folder such as /tmp a user moves only what it
// owns; the deepest folder that exists counts either way, since the user could make the missing folders there. A
// Docker socket the user may write is root on the host, so it counts too; it is read through its link, since
// /var/run/docker.sock is often a link whose own mode is open. ACLs and sudo rules are not read: a coordinator's user
// with passwordless sudo reaches everything, and no check here can see it.

import { lstat, readdir, realpath } from "node:fs/promises";
import { join, parse, relative, sep } from "node:path";
import type { Result, Runner } from "./forge/api.js";

export type Node = { readonly uid: number; readonly gid: number; readonly mode: number; readonly dir: boolean };
export type Person = { readonly name: string; readonly uid: number; readonly gids: readonly number[] };

export type Fs = {
  readonly stat: (path: string) => Promise<Node | "none">;
  readonly list: (dir: string) => Promise<readonly string[]>;
  readonly real: (path: string) => Promise<string>;
};

export type Guard =
  | { readonly kind: "unset" }
  | { readonly kind: "clear"; readonly name: string }
  | { readonly kind: "reached"; readonly name: string; readonly problems: readonly string[] }
  | { readonly kind: "failed"; readonly reason: string };

const GROUP_WRITE = 0o020;
const OTHER_WRITE = 0o002;
const STICKY = 0o1000;
const DOCKER_SOCKETS: readonly string[] = ["/var/run/docker.sock", "/run/docker.sock"];

export const REAL_FS: Fs = {
  stat: async (path) => {
    const s = await lstat(path).catch(() => undefined);
    return s === undefined ? "none" : { uid: s.uid, gid: s.gid, mode: s.mode, dir: s.isDirectory() };
  },
  list: async (dir) => readdir(dir).catch(() => []),
  real: (path) => realpath(path),
};

type Seen = { readonly path: string; readonly node: Node };
type Role = "above" | "deepest" | "inside";

function writeVia(person: Person, node: Node): string {
  if ((node.mode & GROUP_WRITE) !== 0 && person.gids.includes(node.gid)) {
    return `through group ${node.gid}`;
  }
  return (node.mode & OTHER_WRITE) === 0 ? "" : "as anyone may";
}

function reachOf(person: Person, seen: Seen, role: Role): string {
  if (seen.node.uid === person.uid) {
    return `${person.name} owns ${seen.path}`;
  }
  const sticky = role === "above" && (seen.node.mode & STICKY) !== 0;
  const via = sticky ? "" : writeVia(person, seen.node);
  return via === "" ? "" : `${person.name} can write ${seen.path} ${via}`;
}

function chainOf(path: string): readonly string[] {
  const { root } = parse(path);
  const chain = [root];
  for (const part of relative(root, path).split(sep)) {
    if (part !== "") {
      chain.push(join(chain.at(-1) ?? root, part));
    }
  }
  return chain;
}

async function existing(fs: Fs, path: string): Promise<readonly Seen[]> {
  const seen: Seen[] = [];
  for (const step of chainOf(path)) {
    const node = await fs.stat(step);
    if (node === "none") {
      break;
    }
    seen.push({ path: step, node });
  }
  return seen;
}

function chainProblems(person: Person, seen: readonly Seen[]): readonly string[] {
  return seen.map((s, at) => reachOf(person, s, at === seen.length - 1 ? "deepest" : "above"));
}

async function resolvedChain(fs: Fs, target: string, seen: readonly Seen[]): Promise<readonly Seen[]> {
  const deepest = seen.at(-1)?.path;
  if (deepest === undefined) {
    return [];
  }
  const real = await fs.real(deepest).catch(() => deepest);
  return real === deepest ? [] : existing(fs, join(real, relative(deepest, target)));
}

async function inside(fs: Fs, dir: string): Promise<readonly Seen[]> {
  const found: Seen[] = [];
  for (const name of await fs.list(dir)) {
    const path = join(dir, name);
    const node = await fs.stat(path);
    if (node !== "none") {
      found.push({ path, node }, ...(node.dir ? await inside(fs, path) : []));
    }
  }
  return found;
}

async function socketProblems(fs: Fs, person: Person, sockets: readonly string[]): Promise<readonly string[]> {
  const problems: string[] = [];
  for (const named of sockets) {
    const path = await fs.real(named).catch(() => named);
    const node = await fs.stat(path);
    const reach = node === "none" ? "" : reachOf(person, { path, node }, "inside");
    problems.push(reach === "" ? "" : `${reach}, the Docker socket, which is root on this host`);
  }
  return problems;
}

async function pathProblems(fs: Fs, person: Person, home: string): Promise<readonly string[]> {
  const target = join(home, "approvals");
  const written = await existing(fs, target);
  const resolved = await resolvedChain(fs, target, written);
  const within = written.at(-1)?.path === target ? await inside(fs, target) : [];
  return [
    ...chainProblems(person, written),
    ...chainProblems(person, resolved),
    ...within.map((s) => reachOf(person, s, "inside")),
  ];
}

export async function approvalsReach(input: {
  readonly home: string;
  readonly person: Person;
  readonly fs?: Fs;
  readonly sockets?: readonly string[];
}): Promise<readonly string[]> {
  const { person } = input;
  const fs = input.fs ?? REAL_FS;
  if (person.uid === 0) {
    return [`${person.name} can write every file on the host`];
  }
  const problems = [
    ...(await pathProblems(fs, person, input.home)),
    ...(await socketProblems(fs, person, input.sockets ?? DOCKER_SOCKETS)),
  ];
  return [...new Set(problems.filter((p) => p !== ""))];
}

function idsOf(text: string): readonly number[] {
  return text
    .trim()
    .split(/\s+/)
    .filter((w) => /^\d+$/.test(w))
    .map(Number);
}

export async function personOf(input: {
  readonly name: string;
  readonly run: Runner;
  readonly env: NodeJS.ProcessEnv;
}): Promise<Result<Person>> {
  const { name, run, env } = input;
  const uid = await run({ bin: "id", args: ["-u", name], stdin: "", env });
  const groups = uid.code === 0 ? await run({ bin: "id", args: ["-G", name], stdin: "", env }) : uid;
  const [id] = idsOf(uid.stdout);
  if (groups.code !== 0 || id === undefined) {
    const said = groups.stderr.trim();
    return { kind: "failed", reason: `cannot read the OS user ${name}: ${said === "" ? `exit ${groups.code}` : said}` };
  }
  return { kind: "ok", value: { name, uid: id, gids: idsOf(groups.stdout) } };
}

type GuardInput = {
  readonly home: string;
  readonly name: string | undefined;
  readonly run: Runner;
  readonly env: NodeJS.ProcessEnv;
  readonly fs?: Fs;
};

async function reachedBy(input: GuardInput, person: Person): Promise<Guard> {
  const problems = await approvalsReach({ home: input.home, person, fs: input.fs ?? REAL_FS });
  return problems.length === 0
    ? { kind: "clear", name: person.name }
    : { kind: "reached", name: person.name, problems };
}

export async function guardApprovals(input: GuardInput): Promise<Guard> {
  const name = input.name ?? "";
  if (name === "") {
    return { kind: "unset" };
  }
  const person = await personOf({ name, run: input.run, env: input.env });
  return person.kind === "failed" ? person : reachedBy(input, person.value);
}

export function guardRefusal(guard: Guard): string {
  if (guard.kind === "failed") {
    return guard.reason;
  }
  return guard.kind === "reached"
    ? `the coordinator's OS user ${guard.name} can write the approvals: ${guard.problems.join("; ")}; give the approvals folder and every folder above it to the factory user, closed to ${guard.name}`
    : "";
}
