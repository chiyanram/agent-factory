// setup-cli — `agent-factory setup`, `agent-factory box build <project>`, `box cache <project>` (cache-cli.ts) and
// `agent-factory app-token <owner/name>`: each setup step (a runner's token, the Discord webhook and door, the coordinator's settings, and the status lines for
// the box, each runner's token and the release), the token stores a step writes to (the factory's and the coordinator
// seat's), the box image build, and the GitHub App token for one repository that the factory user mints through its
// one sudo rule. setup status also checks the host itself (host-check.ts): the Node, the user service manager, Sysbox for
// the vm runner, no other person beside the srt runner, and the approvals out of the coordinator's OS user's reach.

import { join } from "node:path";
import { homedir, userInfo } from "node:os";
import { buildBox, chooseBox, hostDocker, type BoxChoice, type Built } from "./core/box/index.js";
import { npmPacker } from "./core/box/pack.js";
import { locateToolchains, toolchainLines } from "./core/box/srt-toolchains.js";
import {
  claudeTokenStatus,
  copilotMeta,
  openStore,
  saveClaudeToken,
  saveCopilotToken,
  saveDiscordWebhook,
  seatHome,
  tokenStatus,
  type Age,
  type Meta,
  type Opened,
  type Status,
  type TokenStore,
} from "./core/token/index.js";
import { mint, readAppConfig, realHttp } from "./core/app-token.js";
import { versionCheck } from "./core/init/latest.js";
import { openAgentCli, type AgentCli } from "./core/agent/index.js";
import { installCoordinator } from "./coordinator-cli.js";
import { setupDoorDiscord } from "./door-cli.js";
import { factoryHome, type Io, nodeWanted, packageDir, placesOf, resolvedRun, version } from "./cli-common.js";
import { serviceCheck, serviceCommand } from "./service-cli.js";
import { hostChecks } from "./core/host-check.js";
import { othersOnHost } from "./core/box/people.js";
import { approvalsGuard, hostBoxPlan } from "./dispatch-cli.js";
import { cacheCommand, type CacheHost } from "./cache-cli.js";
import { openProjectForge } from "./core/forge/index.js";
import { pluginSetup } from "./plugin-cli.js";

type AppTokenArgs = {
  readonly positionals: readonly string[];
  readonly io: Io;
};

type BoxCommandArgs = {
  readonly positionals: readonly string[];
  readonly io: Io;
};

type SetupArgs = {
  readonly positionals: readonly string[];
  readonly seat: string | undefined;
  readonly io: Io;
};

export async function appTokenCommand({ positionals, io }: AppTokenArgs): Promise<number> {
  const [project] = positionals;
  if (project === undefined || positionals.length !== 1) {
    io.err("usage: agent-factory app-token <owner/name>\n");
    return 64;
  }
  const me = userInfo();
  const config = await readAppConfig({ home: me.homedir, me: { uid: me.uid } });
  const minted =
    config.kind === "ok"
      ? await mint({
          config: config.value,
          project,
          http: realHttp,
          now: Math.floor(Date.now() / 1000),
          cacheDir: join(me.homedir, ".cache", "agent-factory"),
          warn: (line) => io.err(`agent-factory app-token: ${line}\n`),
        })
      : config;
  if (minted.kind === "failed") {
    io.err(`agent-factory app-token: ${minted.reason}\n`);
    return 1;
  }
  io.out(`${JSON.stringify(minted.value)}\n`);
  return 0;
}

const RENEW: Readonly<Record<"claude" | "copilot", string>> = {
  claude: "renew it: claude setup-token, then agent-factory setup claude",
  copilot: "renew it: make a new fine-grained token, then agent-factory setup copilot",
};

function ageLine(runner: "claude" | "copilot", age: Age, meta: Meta): { readonly line: string; readonly ok: boolean } {
  const renew = RENEW[runner];
  switch (age.kind) {
    case "valid":
      return { line: `${runner} token: valid, ${age.daysLeft} days left (expires ${meta.expiresAt})`, ok: true };
    case "expiring":
      return { line: `${runner} token: expires in ${age.daysLeft} days (${meta.expiresAt}); ${renew}`, ok: true };
    case "expired":
      return { line: `${runner} token: expired at ${age.since}; ${renew}`, ok: false };
    case "unknown":
      return { line: `${runner} token: unknown age: ${age.reason}`, ok: false };
  }
}

function tokenLine(status: Status): { readonly line: string; readonly ok: boolean } {
  return status.kind === "none"
    ? { line: `claude token: none: ${status.reason}`, ok: false }
    : ageLine("claude", status.age, status.meta);
}

async function seatLine(io: Io): Promise<string> {
  const store = seatStore(io);
  const status: Status =
    store.kind === "refused"
      ? { kind: "none", reason: store.reason, missing: false }
      : await tokenStatus({ store: store.store, runner: "claude-coordinator", now: new Date() });
  if (status.kind === "none") {
    return `coordinator seat token: none for this OS user, so the chat shares the runs' limit (${status.reason})`;
  }
  return `coordinator seat ${ageLine("claude", status.age, status.meta).line.replace("setup claude", "setup claude --seat coordinator")}`;
}

function copilotLines(status: Status): { readonly lines: readonly string[]; readonly ok: boolean } {
  if (status.kind === "none") {
    return status.missing ? { lines: [], ok: true } : { lines: [`copilot token: none: ${status.reason}`], ok: false };
  }
  const line = ageLine("copilot", status.age, status.meta);
  return { lines: [line.line], ok: line.ok };
}

async function srtLines(io: Io, box: BoxChoice): Promise<{ readonly lines: readonly string[]; readonly ok: boolean }> {
  const home = factoryHome(io.env);
  if (box.kind !== "chosen" || box.place !== "srt" || home.kind === "refused") {
    return { lines: [], ok: true };
  }
  const toolchains = await locateToolchains({ env: io.env, home: homedir(), factoryHome: home.path });
  return { lines: toolchainLines(toolchains, homedir()), ok: toolchains.refused.length === 0 };
}

async function latestLines(io: Io): Promise<readonly string[]> {
  return io.latestRelease === undefined ? [] : [versionCheck(version(), await io.latestRelease()).line];
}

async function hostLines(io: Io, box: BoxChoice): Promise<{ readonly lines: readonly string[]; readonly ok: boolean }> {
  const home = factoryHome(io.env);
  const checks = await hostChecks({
    platform: io.system.platform,
    uid: io.system.uid,
    node: process.versions.node,
    engines: nodeWanted(),
    box,
    docker: "docker",
    env: hostDocker(io.env, io.system.run).env,
    run: io.system.run,
    others: () => othersOnHost(io.system.uid),
    approvals: async () =>
      home.kind === "home" ? approvalsGuard(io, home.path) : { kind: "failed", reason: home.reason },
  });
  return { lines: checks.map((c) => c.line), ok: checks.every((c) => c.ok) };
}

export async function setupStatus({ store, io }: { readonly store: TokenStore; readonly io: Io }): Promise<number> {
  const box = chooseBox(io.env);
  const srt = await srtLines(io, box);
  const boxLines =
    box.kind === "chosen"
      ? [`box: ${box.place}`, ...box.risks.map((r) => `  risk: ${r}`), ...srt.lines.map((l) => `  ${l}`)]
      : [`box: refused: ${box.reason}`];
  const host = await hostLines(io, box);
  const token = tokenLine(await claudeTokenStatus({ store, now: new Date() }));
  const copilot = copilotLines(await tokenStatus({ store, runner: "copilot", now: new Date() }));
  const seat = await seatLine(io);
  const services = await serviceCheck(io, userHome(io));
  io.out(
    [...boxLines, ...host.lines, token.line, seat, ...copilot.lines, ...services.lines, ...(await latestLines(io))]
      .map((l) => `${l}\n`)
      .join(""),
  );
  return [box.kind === "chosen", srt.ok, host.ok, token.ok, copilot.ok, services.ok].every(Boolean) ? 0 : 1;
}

export function userHome(io: Io): string {
  const named = io.env.HOME;
  return named !== undefined && named.startsWith("/") ? named : homedir();
}

export function seatStore(io: Io): Opened {
  return openStore({
    platform: io.system.platform,
    home: seatHome(userHome(io)),
    owner: { uid: io.system.uid },
    run: io.system.run,
    env: io.env,
  });
}

function factoryStore(io: Io): Opened {
  const home = factoryHome(io.env);
  return home.kind === "home"
    ? openStore({
        platform: io.system.platform,
        home: home.path,
        owner: { uid: io.system.uid },
        run: io.system.run,
        env: io.env,
      })
    : home;
}

type SetupInput = {
  readonly store: TokenStore;
  readonly io: Io;
  readonly args: readonly string[];
  readonly seat?: string | undefined;
};

type SetupStep = {
  readonly name: string;
  readonly run: (input: SetupInput) => Promise<number>;
};

const PASTE = "Paste the token that `claude setup-token` printed (it stays hidden), then Enter: ";

async function setupDiscord({ store, io }: { readonly store: TokenStore; readonly io: Io }): Promise<number> {
  const pasted = await io.readSecret("Paste the Discord webhook URL (it is not shown, and never printed): ");
  const saved = await saveDiscordWebhook({ store, pasted, now: new Date() });
  if (saved.kind === "refused") {
    io.err(`agent-factory setup discord: ${saved.reason}\n`);
    return 1;
  }
  io.out(`stored the Discord webhook in ${saved.where}; map notify to the discord plugin in the project file\n`);
  return 0;
}

async function setupClaude({ store, io, seat }: SetupInput): Promise<number> {
  const pasted = await io.readSecret(PASTE);
  const runner = seat === "coordinator" ? "claude-coordinator" : "claude";
  const saved = await saveClaudeToken({ store, pasted, now: new Date(), login: agentOf(io).login, runner });
  if (saved.kind === "refused") {
    io.err(`agent-factory setup claude: ${saved.reason}\n`);
    return 1;
  }
  const whose = runner === "claude" ? "claude token" : "coordinator's own claude token";
  io.out(`stored the ${whose} in ${saved.where}; made ${saved.meta.madeAt}, expires ${saved.meta.expiresAt}\n`);
  io.out(`${saved.note}\n`);
  return 0;
}

export function agentOf(io: Io): AgentCli {
  return openAgentCli({ env: io.env, run: io.system.agent });
}

const COPILOT_PASTE =
  "Paste the fine-grained GitHub token that has only the Copilot requests permission (it stays hidden), then Enter: ";

async function setupCopilot({ store, io, args }: SetupInput): Promise<number> {
  const typed =
    args[0] ??
    (io.readLine === undefined ? "" : await io.readLine("The token's expiry date, as GitHub shows it (YYYY-MM-DD): "));
  const meta = copilotMeta(typed, new Date());
  if (meta.kind === "failed") {
    io.err(`agent-factory setup copilot: not stored: ${meta.reason}\n`);
    return 1;
  }
  const pasted = await io.readSecret(COPILOT_PASTE);
  const saved = await saveCopilotToken({ store, pasted, expires: typed, now: new Date() });
  if (saved.kind === "refused") {
    io.err(`agent-factory setup copilot: ${saved.reason}\n`);
    return 1;
  }
  io.out(`stored the copilot token in ${saved.where}; made ${saved.meta.madeAt}, expires ${saved.meta.expiresAt}\n`);
  return 0;
}

function baseDir(): string {
  return join(packageDir(), "images", "factory-box");
}

function builtLine(project: string, b: Built): string {
  return b.layer === "project"
    ? `box ${project}: ${b.image} (base ${b.base}, with box.Dockerfile)`
    : `box ${project}: ${b.image} (the base; no box.Dockerfile)`;
}

type BoxArgs = { readonly kind: "build" | "cache"; readonly project: string } | { readonly kind: "usage" };

function boxArgs(positionals: readonly string[]): BoxArgs {
  const [sub, project] = positionals;
  return (sub === "build" || sub === "cache") && project !== undefined && positionals.length === 2
    ? { kind: sub, project }
    : { kind: "usage" };
}

function boxCache(project: string, io: Io): Promise<number> {
  return resolvedRun("box cache", project, io, async (resolved) => {
    const home = factoryHome(resolved.env);
    if (home.kind === "refused") {
      resolved.err(`agent-factory box cache: ${home.reason}\n`);
      return 1;
    }
    const host: CacheHost = {
      home: home.path,
      env: resolved.env,
      plan: () => hostBoxPlan(resolved, home.path, project),
      gitHost: async () => {
        const opened = await openProjectForge(
          { env: resolved.env, log: (line) => resolved.err(`${line}\n`) },
          { home: home.path, project, plugins: await pluginSetup(home.path, resolved.env) },
        );
        return opened.kind === "ok" ? { kind: "ok", value: opened.value.forge } : opened;
      },
      now: Date.now,
    };
    return cacheCommand(project, host, { out: resolved.out, err: resolved.err });
  });
}

export async function boxCommand({ positionals, io }: BoxCommandArgs): Promise<number> {
  const parsed = boxArgs(positionals);
  if (parsed.kind === "usage") {
    io.err("usage: agent-factory box build <project> | box cache <project>\n");
    return 64;
  }
  if (parsed.kind === "cache") {
    return boxCache(parsed.project, io);
  }
  const home = factoryHome(io.env);
  if (home.kind === "refused") {
    io.err(`agent-factory box: ${home.reason}\n`);
    return 1;
  }
  io.err("building the box image; the first build takes some minutes\n");
  const { project } = parsed;
  const built = await buildBox({
    docker: hostDocker(io.env, io.system.run),
    home: home.path,
    project,
    baseDir: baseDir(),
    pack: npmPacker({ run: io.system.run, env: io.env, pkg: packageDir() }),
  });
  if (built.kind === "failed") {
    io.err(`agent-factory box: ${built.reason}\n`);
    return 1;
  }
  io.out(`${builtLine(project, built.value)}\n`);
  return 0;
}

async function setupCoordinator({ io }: { readonly io: Io }): Promise<number> {
  const places = placesOf(io);
  const dir = places.kind === "ok" ? await installCoordinator(places.value) : places;
  if (dir.kind === "failed") {
    io.err(`agent-factory setup coordinator: ${dir.reason}\n`);
    return 1;
  }
  io.out(`coordinator settings in ${dir.value}; start the session with agent-factory coordinator\n`);
  return 0;
}

const SETUP: readonly SetupStep[] = [
  { name: "claude", run: setupClaude },
  { name: "copilot", run: setupCopilot },
  { name: "discord", run: setupDiscord },
  { name: "status", run: setupStatus },
];

function ownStep(positionals: readonly string[], io: Io): (() => Promise<number>) | undefined {
  const own: Readonly<Record<string, () => Promise<number>>> = {
    coordinator: () => setupCoordinator({ io }),
    "door-discord": () => setupDoorDiscord(io),
  };
  const name = positionals[0] ?? "";
  if (name === "service") {
    return () => serviceCommand({ positionals, io, userHome: userHome(io) });
  }
  return positionals.length === 1 && Object.hasOwn(own, name) ? own[name] : undefined;
}

export async function setupCommand({ positionals, seat, io }: SetupArgs): Promise<number> {
  const run = ownStep(positionals, io);
  return run === undefined ? setupStep({ positionals, seat, io }) : run();
}

async function setupStep({
  positionals,
  seat,
  io,
}: {
  readonly positionals: readonly string[];
  readonly seat: string | undefined;
  readonly io: Io;
}): Promise<number> {
  const step = SETUP.find((s) => s.name === positionals[0] && seatFits(s.name, seat));
  if (step === undefined) {
    io.err(
      "usage: agent-factory setup claude [--seat coordinator] | copilot [YYYY-MM-DD] | discord | door-discord | status | coordinator | service <project>|door-discord [remove]\n",
    );
    return 64;
  }
  const store = seat === undefined ? factoryStore(io) : seatStore(io);
  if (store.kind === "refused") {
    io.err(`agent-factory setup: ${store.reason}\n`);
    return 1;
  }
  return step.name === "status"
    ? resolvedRun("setup status", undefined, io, (resolved) => step.run({ store: store.store, io: resolved, args: [] }))
    : step.run({ store: store.store, io, args: positionals.slice(1), seat });
}

function seatFits(step: string, seat: string | undefined): boolean {
  return seat === undefined || (step === "claude" && seat === "coordinator");
}
