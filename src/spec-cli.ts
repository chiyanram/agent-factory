// spec-cli — `agent-factory spec`: check a ticket's spec and print its hash and next step, print an empty spec, or
// print the stored text; specsAt finds where a ticket's spec and approval live for the commands that read them.
// `start` and `waive` record a person's START and waiver through the terminal door; withLoop starts the orchestrator
// loop in the background after a START or an approval when none runs, and wakes one that runs as a service and
// sleeps (wake.ts). `approve`, `review-again` and `approval` record
// or read a person's word on a spec's hash; `poll` prints one line of facts per open change.
//
// `spec --show` escapes terminal control characters, so a spec cannot move the cursor or set a title.

import { dirname, isAbsolute, join } from "node:path";
import { DEFAULT_CLAIM_LABEL, format, poll as pollForge } from "./core/poll.js";
import { openProject, openProjectForge } from "./core/forge/index.js";
import type { Forge } from "./core/forge/types.js";
import type { Result } from "./core/forge/api.js";
import {
  beforeApproval,
  checkSpec,
  plainName,
  readSpec,
  template,
  type Refused,
  type Spec,
  type SpecStore,
} from "./core/spec.js";
import { plannedCheck, raisedWhy } from "./core/lane.js";
import { brokenCites, specCites } from "./core/spec-cites.js";
import { openOnce, specStoreOf } from "./core/spec-store.js";
import { inertText } from "./core/dispatch/trace.js";
import { specNext } from "./core/dispatch/spec-next.js";
import { loopFile, loopRunning } from "./core/dispatch/orchestrator-loop.js";
import { wake } from "./core/dispatch/wake.js";
import { approvalState, staleWhy } from "./core/approval.js";
import { approveAtTerminal, reviewAgainAtTerminal, startAtTerminal, waiveAtTerminal } from "./core/door/terminal.js";
import { ENGINE_PROCESS } from "./core/process/read.js";
import { pluginSetup } from "./plugin-cli.js";
import { settingName, settingOf } from "./core/settings/machine.js";
import { factoryHome, type Io, projectRun, resolvedRun } from "./cli-common.js";

type SpecArgs = {
  readonly template: boolean;
  readonly show: boolean;
  readonly positionals: readonly string[];
  readonly io: Io;
};

type StartArgs = {
  readonly yes: boolean;
  readonly noLoop: boolean;
  readonly positionals: readonly string[];
  readonly io: Io;
};

type WaiveArgs = {
  readonly positionals: readonly string[];
  readonly io: Io;
};

type PollArgs = {
  readonly json: boolean;
  readonly positionals: readonly string[];
  readonly io: Io;
};

type ApproveCommandArgs = {
  readonly noLoop: boolean;
  readonly positionals: readonly string[];
  readonly io: Io;
};

type ReviewAgainArgs = {
  readonly positionals: readonly string[];
  readonly io: Io;
};

type ApprovalArgs = {
  readonly positionals: readonly string[];
  readonly io: Io;
};

export async function spec({ template: wantTemplate, show, positionals, io }: SpecArgs): Promise<number> {
  if (wantTemplate && show) {
    io.err("usage: agent-factory spec <project> <ticket> --show, or agent-factory spec --template <ticket>\n");
    return 64;
  }
  return wantTemplate ? specTemplate(positionals, io) : specOf(positionals, io, show);
}

function specTemplate(positionals: readonly string[], io: Io): Promise<number> {
  const [ticket] = positionals;
  if (ticket === undefined) {
    io.err("usage: agent-factory spec --template <ticket>\n");
    return Promise.resolve(64);
  }
  io.out(template(ticket));
  return Promise.resolve(0);
}

async function specOf(positionals: readonly string[], io: Io, show: boolean): Promise<number> {
  const [project, ticket] = positionals;
  if (project === undefined || ticket === undefined) {
    io.err("usage: agent-factory spec <project> <ticket> [--show]\n");
    return 64;
  }
  if (!plainName(project) || !plainName(ticket)) {
    io.err(
      `agent-factory spec: a project and a ticket must be plain names, got ${JSON.stringify(project)} ${JSON.stringify(ticket)}\n`,
    );
    return 1;
  }
  return resolvedRun("spec", project, io, (resolved) => specResolved(resolved, project, ticket, show));
}

async function specResolved(io: Io, project: string, ticket: string, show: boolean): Promise<number> {
  const at = specsAt(io, project, ticket);
  if (at.kind === "refused") {
    io.err(`agent-factory spec: ${at.reason}\n`);
    return 1;
  }
  const read = await readSpec(at.where);
  switch (read.kind) {
    case "refused":
      io.err(`agent-factory spec: ${read.reason}\n`);
      return 1;
    case "missing":
      io.err(`agent-factory spec: no spec at ${read.where}; ${startOne(at.where.store, ticket)}\n`);
      return 1;
    case "found":
      return specRead(io, at.where, read, show);
  }
}

function specRead(
  io: Io,
  at: SpecWhere,
  read: { readonly text: string; readonly where: string },
  show: boolean,
): Promise<number> {
  return show ? Promise.resolve(specShown(io, read.text)) : specFound(io, at, read);
}

function specShown(io: Io, text: string): number {
  io.out(inertText(text));
  return 0;
}

function startOne(store: SpecStore, ticket: string): string {
  return store.kind === "local"
    ? `start one with: agent-factory spec --template ${ticket}`
    : `write the spec in the issue's body; agent-factory spec --template ${ticket} prints the template`;
}

type SpecWhere = {
  readonly home: string;
  readonly store: SpecStore;
  readonly project: string;
  readonly ticket: string;
};

export function specsAt(
  io: Io,
  project: string,
  ticket: string,
): { readonly kind: "at"; readonly where: SpecWhere } | Refused {
  const home = factoryHome(io.env);
  if (home.kind === "refused") {
    return home;
  }
  const store = specStoreOf({ env: io.env, home: home.path, open: openOnce(() => issuesOf(io, home.path, project)) });
  return store.kind === "ok"
    ? { kind: "at", where: { home: home.path, store: store.value, project, ticket } }
    : { kind: "refused", reason: store.reason };
}

async function issuesOf(io: Io, home: string, project: string): Promise<Result<Forge>> {
  const opened = await openProjectForge(
    { env: io.env, log: (line) => io.err(`${line}\n`) },
    { home, project, plugins: await pluginSetup(home, io.env) },
  );
  return opened.kind === "ok" ? { kind: "ok", value: opened.value.forge } : opened;
}

async function specFound(
  io: Io,
  at: SpecWhere,
  read: { readonly text: string; readonly where: string },
): Promise<number> {
  const checked = checkSpec(read.text);
  if (checked.kind === "invalid") {
    io.err(`agent-factory spec: ${read.where} is not ready:\n${checked.problems.map((p) => `  - ${p}\n`).join("")}`);
    return 2;
  }
  const before = await beforeDesignReview(io, at, checked.spec, read.text);
  if (before.length > 0) {
    io.err(`agent-factory spec: ${read.where} is not ready:\n${before.map((p) => `  - ${p}\n`).join("")}`);
    return 2;
  }
  io.out(`spec ${at.project}/${at.ticket} ${checked.spec.hash} ${read.where}\n`);
  const next = await specNext({ ...at, spec: checked.spec, lanes: ENGINE_PROCESS.lanes, now: Date.now() });
  io.out(next === "" ? "" : `${next}\n`);
  return 0;
}

async function beforeDesignReview(io: Io, at: SpecWhere, read: Spec, text: string): Promise<readonly string[]> {
  const raise = await plannedCheck({ home: at.home, project: at.project, spec: read });
  const raised =
    raise.kind === "failed" ? [raise.reason] : raise.value.kind === "raised" ? [raisedWhy(raise.value)] : [];
  return [...(await beforeApproval(at, read)), ...raised, ...(await citesChecked(io, [text]))];
}

async function citesChecked(io: Io, texts: readonly string[]): Promise<readonly string[]> {
  const clone = settingOf(io.env, "clone") ?? "";
  if (isAbsolute(clone)) {
    return brokenCites({ repo: clone, env: io.env }, texts);
  }
  const n = specCites(texts.join("\n")).length;
  if (n > 0) {
    io.err(`agent-factory spec: ${n} cite(s) not checked: ${noClone(clone)}; the design review checks them\n`);
  }
  return [];
}

function noClone(clone: string): string {
  return clone === ""
    ? "no clone set (FACTORY_REPO)"
    : `FACTORY_REPO must be an absolute path, got ${JSON.stringify(clone)}`;
}

export async function branchOnHost(io: Io, home: string, project: string, ticket: string): Promise<Result<boolean>> {
  const opened = await openProjectForge(
    { env: io.env, log: (line) => io.err(`${line}\n`) },
    { home, project, plugins: await pluginSetup(home, io.env) },
  );
  return opened.kind === "ok" ? opened.value.forge.branchExists({ branch: `factory/${ticket}` }) : opened;
}

type TicketArgs = { readonly project: string; readonly ticket: string };

function startTarget(positionals: readonly string[]): TicketArgs | "bad" {
  const [project, ticket] = positionals.length === 2 ? positionals : [];
  return [project, ticket].every((n) => n !== undefined && plainName(n))
    ? { project: String(project), ticket: String(ticket) }
    : "bad";
}

async function branchAt(
  io: Io,
  target: TicketArgs,
): Promise<Result<{ readonly home: string; readonly there: boolean }>> {
  const home = factoryHome(io.env);
  if (home.kind === "refused") {
    return { kind: "failed", reason: home.reason };
  }
  const there = await branchOnHost(io, home.path, target.project, target.ticket);
  return there.kind === "ok" ? { kind: "ok", value: { home: home.path, there: there.value } } : there;
}

export async function startCommand({ positionals, yes, noLoop, io }: StartArgs): Promise<number> {
  const target = startTarget(positionals);
  if (target === "bad") {
    io.err("usage: agent-factory start <project> <ticket> [--yes] [--no-loop]\n");
    return 64;
  }
  return resolvedRun("start", target.project, io, async (resolved) => {
    const code = await startResolved(target, yes, resolved);
    return code === 0 && !noLoop ? withLoop("start", io, target.project) : code;
  });
}

export async function withLoop(name: string, io: Io, project: string): Promise<number> {
  const home = factoryHome(io.env);
  if (home.kind === "refused") {
    return 0;
  }
  const running = await loopRunning({ home: home.path, project });
  if (running !== "none") {
    await wake({ home: home.path, project });
    io.out(`the orchestrator loop for ${project} is already running (pid ${running})\n`);
    return 0;
  }
  const log = join(dirname(loopFile(home.path, project)), "loop.log");
  const started = await io.system.background({ args: ["dispatch", project], log });
  if (started.kind === "failed") {
    io.err(
      `agent-factory ${name}: the orchestrator loop did not start: ${started.reason}; run agent-factory dispatch ${project}\n`,
    );
    return 0;
  }
  io.out(
    `started the orchestrator loop for ${project} (pid ${started.value}); it ends when no ticket is in flight; log ${log}\n`,
  );
  return 0;
}

async function startResolved(target: TicketArgs, yes: boolean, io: Io): Promise<number> {
  const branch = await branchAt(io, target);
  if (branch.kind === "failed") {
    io.err(`agent-factory start: refused: ${branch.reason}\n`);
    return 1;
  }
  const result = await startAtTerminal(io.env, {
    where: { home: branch.value.home, ...target },
    at: new Date().toISOString(),
    branch: branch.value.there ? "present" : "absent",
    confirmed: yes,
  });
  return startOutcome(io, result);
}

function startOutcome(io: Io, result: Awaited<ReturnType<typeof startAtTerminal>>): number {
  switch (result.kind) {
    case "started":
      io.out(
        `started ${result.record.project}/${result.record.ticket} by ${result.record.by} at ${result.record.at}\n`,
      );
      return 0;
    case "ask":
      io.err(`agent-factory start: ${result.question}; run it again with --yes to START anyway\n`);
      return 3;
    case "refused":
      io.err(`agent-factory start: refused: ${result.reason}\n`);
      return 1;
  }
}
export async function waiveCommand({ positionals, io }: WaiveArgs): Promise<number> {
  const [project, ticket, head] = positionals;
  const target = startTarget([project, ticket].flatMap((n) => (n === undefined ? [] : [n])));
  if (positionals.length !== 3 || target === "bad") {
    io.err("usage: agent-factory waive <project> <ticket> <the full commit id of the head>\n");
    return 64;
  }
  const result = await waiveAt(io, target, String(head));
  if (result.kind === "refused") {
    io.err(`agent-factory waive: refused: ${result.reason}\n`);
    return 1;
  }
  const r = result.record;
  io.out(`waived the test checks of ${r.project}/${r.ticket} at ${r.head} by ${r.by} at ${r.at}\n`);
  return 0;
}

async function waiveAt(io: Io, target: TicketArgs, head: string): ReturnType<typeof waiveAtTerminal> {
  const home = factoryHome(io.env);
  return home.kind === "home"
    ? waiveAtTerminal(io.env, { where: { home: home.path, ...target }, head, at: new Date().toISOString() })
    : home;
}

export function poll(args: PollArgs): Promise<number> {
  if (args.positionals.length > 1) {
    args.io.err("usage: agent-factory poll [<project>] [--json]\n");
    return Promise.resolve(64);
  }
  return projectRun("poll", args.positionals[0], args.io, "agent-factory poll <project>", (io) =>
    pollResolved({ ...args, io }),
  );
}

async function pollResolved({ json, io }: PollArgs): Promise<number> {
  const label = settingOf(io.env, "claimLabel") ?? DEFAULT_CLAIM_LABEL;
  if (label.trim() === "") {
    io.err(`agent-factory poll: ${settingName("claimLabel")} is set but empty\n`);
    return 1;
  }
  const opened = await openProject({ env: io.env, log: (line) => io.err(`${line}\n`) });
  if (opened.kind === "failed") {
    io.err(`agent-factory poll: ${opened.reason}\n`);
    return 1;
  }
  const forge = opened.value.forge;
  const result = await pollForge({ forge, label });
  if (result.kind === "failed") {
    io.err(`agent-factory poll: ${result.reason}\n`);
    return 1;
  }
  const mark = forge.mark;
  const out = result.value.map((line) => (json ? JSON.stringify(line) : format({ line, mark })));
  io.out(out.map((line) => `${line}\n`).join(""));
  return 0;
}

type ApproveArgs = TicketArgs & { readonly hash: string };

function approveArgs(positionals: readonly string[]): ApproveArgs | "bad" | "two" {
  const [project, ticket, hash] = positionals;
  if (positionals.length === 4) {
    return "two";
  }
  return positionals.length === 3 ? { project: String(project), ticket: String(ticket), hash: String(hash) } : "bad";
}

export async function approveCommand({ positionals, noLoop, io }: ApproveCommandArgs): Promise<number> {
  const args = approveArgs(positionals);
  if (args === "two") {
    io.err(
      "agent-factory approve: refused: give the one hash agent-factory spec printed; the design is the spec's ## Design section, so the spec's hash binds it\n",
    );
    return 64;
  }
  if (args === "bad") {
    io.err(
      "usage: agent-factory approve <project> <ticket> <the full hash> [--no-loop], as agent-factory spec printed it\n",
    );
    return 64;
  }
  if (!plainName(args.project)) {
    io.err(`agent-factory approve: refused: ${JSON.stringify(args.project)} is not a plain project name\n`);
    return 1;
  }
  return resolvedRun("approve", args.project, io, (resolved) => approveResolved(args, noLoop, resolved));
}

async function approveResolved(args: ApproveArgs, noLoop: boolean, io: Io): Promise<number> {
  const { project, ticket } = args;
  const at = specsAt(io, project, ticket);
  if (at.kind === "refused") {
    io.err(`agent-factory approve: refused: ${at.reason}\n`);
    return 1;
  }
  const result = await approveAtTerminal(io.env, {
    where: at.where,
    seenHash: args.hash,
    at: new Date().toISOString(),
  });
  if (result.kind === "refused") {
    io.err(`agent-factory approve: refused: ${result.reason}\n`);
    return 1;
  }
  const r = result.record;
  io.out(`approved ${project}/${ticket}, the hash ${r.spec_hash}, by ${r.by} at ${r.at}\n`);
  return noLoop ? 0 : withLoop("approve", io, project);
}

export async function reviewAgainCommand({ positionals, io }: ReviewAgainArgs): Promise<number> {
  const args = approveArgs(positionals);
  if (args === "bad" || args === "two") {
    io.err("usage: agent-factory review-again <project> <ticket> <the full hash>, as agent-factory spec printed it\n");
    return 64;
  }
  if (!plainName(args.project)) {
    io.err(`agent-factory review-again: refused: ${JSON.stringify(args.project)} is not a plain project name\n`);
    return 1;
  }
  return resolvedRun("review-again", args.project, io, (resolved) => reviewAgainResolved(args, resolved));
}

async function reviewAgainResolved(args: ApproveArgs, io: Io): Promise<number> {
  const { project, ticket } = args;
  const at = specsAt(io, project, ticket);
  const result =
    at.kind === "refused"
      ? at
      : await reviewAgainAtTerminal(io.env, { where: at.where, seenHash: args.hash, at: new Date().toISOString() });
  if (result.kind === "refused") {
    io.err(`agent-factory review-again: refused: ${result.reason}\n`);
    return 1;
  }
  const r = result.record;
  io.out(`review once more: ${project}/${ticket}, the hash ${r.spec_hash}, by ${r.by} at ${r.at}\n`);
  return 0;
}

export async function approvalCommand({ positionals, io }: ApprovalArgs): Promise<number> {
  const [project, ticket] = positionals;
  if (project === undefined || ticket === undefined) {
    io.err("usage: agent-factory approval <project> <ticket>\n");
    return 64;
  }
  if (!plainName(project)) {
    io.err(`agent-factory approval: refused: ${JSON.stringify(project)} is not a plain project name\n`);
    return 1;
  }
  return resolvedRun("approval", project, io, (resolved) => approvalResolved(resolved, project, ticket));
}

async function approvalAt(io: Io, project: string, ticket: string): ReturnType<typeof approvalState> {
  const at = specsAt(io, project, ticket);
  return at.kind === "at" ? approvalState(at.where) : at;
}

async function approvalResolved(io: Io, project: string, ticket: string): Promise<number> {
  const state = await approvalAt(io, project, ticket);
  switch (state.kind) {
    case "approved":
      io.out(
        `approved ${project}/${ticket}, the hash ${state.record.spec_hash}, by ${state.record.by} at ${state.record.at}\n`,
      );
      return 0;
    case "stale":
      io.out(`${staleWhy(`${project}/${ticket}`, state)}\n`);
      return 3;
    case "missing":
      io.out(`missing ${project}/${ticket}: not approved\n`);
      return 4;
    case "refused":
      io.err(`agent-factory approval: refused: ${state.reason}\n`);
      return 1;
  }
}
