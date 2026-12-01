// spec-cli — `agent-factory spec`: check a ticket's spec and print its hash and next step, print an empty spec, or
// print the stored text; specsAt finds where a ticket's spec and approval live for the commands that read them.
//
// `spec --show` escapes terminal control characters, so a spec cannot move the cursor or set a title.

import { isAbsolute } from "node:path";
import { openProjectForge } from "./core/forge/index.js";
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
import { ENGINE_PROCESS } from "./core/process/read.js";
import { pluginSetup } from "./plugin-cli.js";
import { settingOf } from "./core/settings/machine.js";
import { factoryHome, type Io, resolvedRun } from "./cli-common.js";

type SpecArgs = {
  readonly template: boolean;
  readonly show: boolean;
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
