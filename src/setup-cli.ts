// setup-cli — `agent-factory setup status` and `agent-factory app-token <owner/name>`: the token stores a setup step
// writes to (the factory's and the coordinator seat's), the status lines for the box, each runner's token and the
// release, and the GitHub App token for one repository that the factory user mints through its one sudo rule.

import { join } from "node:path";
import { homedir, userInfo } from "node:os";
import { chooseBox, type BoxChoice } from "./core/box/index.js";
import { locateToolchains, toolchainLines } from "./core/box/srt-toolchains.js";
import {
  claudeTokenStatus,
  openStore,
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
import { factoryHome, type Io, version } from "./cli-common.js";

type AppTokenArgs = {
  readonly positionals: readonly string[];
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

export async function setupStatus({ store, io }: { readonly store: TokenStore; readonly io: Io }): Promise<number> {
  const box = chooseBox(io.env);
  const srt = await srtLines(io, box);
  const boxLines =
    box.kind === "chosen"
      ? [`box: ${box.place}`, ...box.risks.map((r) => `  risk: ${r}`), ...srt.lines.map((l) => `  ${l}`)]
      : [`box: refused: ${box.reason}`];
  const token = tokenLine(await claudeTokenStatus({ store, now: new Date() }));
  const copilot = copilotLines(await tokenStatus({ store, runner: "copilot", now: new Date() }));
  const seat = await seatLine(io);
  io.out([...boxLines, token.line, seat, ...copilot.lines, ...(await latestLines(io))].map((l) => `${l}\n`).join(""));
  return [box.kind === "chosen", srt.ok, token.ok, copilot.ok].every(Boolean) ? 0 : 1;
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

export function factoryStore(io: Io): Opened {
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
