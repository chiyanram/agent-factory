// unit — the text of the service that runs one project's orchestrator loop (`dispatch <project> --service`) for the
// person's own user: a systemd user unit on Linux, a LaunchAgent on macOS. A user service, not a system one: the loop
// needs the person's home (the factory home, the token store, the git host login) and no root.
//
// The unit holds the command, FACTORY_HOME and the PATH of the shell that installed it, and nothing else. No other
// FACTORY_* variable and no token is written here: a unit file goes stale and nobody reads it, so settings stay in
// the settings files (settings/layers.ts) and tokens in the token store. The service appends to the loop's own log,
// runs/<project>/loop.log, so a loop a door started and a loop the service started write one file.
//
// It starts again only after a failed exit, so a broken setup never spins (P7): a service loop ends on three failed
// passes, or when another loop holds the project's lock, and both are worth another try later. systemd waits the poll
// interval after the exit. launchd has no wait after an exit: it holds back a start that comes sooner than the poll
// interval after the start before it, which is the same wait for a loop that ends at once and none for one that ran
// longer. A usage error (exit 64) would fail the same way every time, so systemd does not start it again; launchd has
// no such rule and tries again at its pace.
//
// Every value is written so the service manager reads back the same text: quoted for systemd, with % doubled, and $
// doubled in the arguments, where systemd would expand it; escaped for the property list. systemd takes the first
// word of a command as a path with no expansion and refuses one that holds a quote or a backslash, so unwritable
// names such a path before a unit is written. A unit carries the factory home it serves, and servesHome reads that
// back, so a unit of the same project under another factory home is told apart.

import { isAbsolute, join } from "node:path";

export type Unit = {
  readonly project: string;
  readonly node: string;
  readonly cli: string;
  readonly home: string;
  readonly path: string;
  readonly pollMinutes: number;
};

export type Host = {
  readonly platform: NodeJS.Platform;
  readonly userHome: string;
  readonly env: NodeJS.ProcessEnv;
};

const UNIT_PREFIX = "agent-factory-";
const UNIT_SUFFIX = ".service";
const LABEL_PREFIX = "dev.agent-factory.";
const USAGE_ERROR = 64;

export function unitName(project: string): string {
  return `${UNIT_PREFIX}${project}${UNIT_SUFFIX}`;
}

export function agentLabel(project: string): string {
  return `${LABEL_PREFIX}${project}`;
}

export function unitFolder(host: Host): string {
  if (host.platform === "darwin") {
    return join(host.userHome, "Library", "LaunchAgents");
  }
  if (host.platform !== "linux") {
    return "none";
  }
  const config = host.env.XDG_CONFIG_HOME;
  return join(config !== undefined && isAbsolute(config) ? config : join(host.userHome, ".config"), "systemd", "user");
}

export function unitFile(host: Host, project: string): string {
  const folder = unitFolder(host);
  if (folder === "none") {
    return "none";
  }
  return join(folder, host.platform === "darwin" ? `${agentLabel(project)}.plist` : unitName(project));
}

export function projectOf(platform: NodeJS.Platform, file: string): string {
  const [prefix, suffix] = platform === "darwin" ? [LABEL_PREFIX, ".plist"] : [UNIT_PREFIX, UNIT_SUFFIX];
  return file.startsWith(prefix) && file.endsWith(suffix) && file.length > prefix.length + suffix.length
    ? file.slice(prefix.length, -suffix.length)
    : "none";
}

export function logFile(unit: { readonly home: string; readonly project: string }): string {
  return join(unit.home, "runs", unit.project, "loop.log");
}

function plain(value: string): string {
  return value.replaceAll("%", "%%");
}

function quoted(value: string): string {
  return `"${plain(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function word(value: string): string {
  return quoted(value).replaceAll("$", "$$$$");
}

function homeLine(home: string): string {
  return `Environment=${quoted(`FACTORY_HOME=${home}`)}`;
}

const NOT_IN_A_COMMAND = /["'\\]/;
const FIRST_PRINTABLE = 32;
const DELETE = 127;

function control(value: string): boolean {
  for (let at = 0; at < value.length; at += 1) {
    const code = value.charCodeAt(at);
    if (code < FIRST_PRINTABLE || code === DELETE) {
      return true;
    }
  }
  return false;
}

export function unwritable(platform: NodeJS.Platform, unit: Unit): string {
  if ([unit.node, unit.cli, unit.home, unit.path].some(control)) {
    return "a path with a line break or a control character cannot be written into a unit";
  }
  return platform === "linux" && NOT_IN_A_COMMAND.test(unit.node)
    ? `systemd refuses a command whose path holds a quote or a backslash: ${unit.node}`
    : "";
}

export function systemdUnit(unit: Unit): string {
  const log = plain(logFile(unit));
  return [
    "[Unit]",
    `Description=agent-factory orchestrator loop for ${unit.project}`,
    "",
    "[Service]",
    `ExecStart=${quoted(unit.node)} ${word(unit.cli)} dispatch ${unit.project} --service`,
    homeLine(unit.home),
    `Environment=${quoted(`PATH=${unit.path}`)}`,
    "Restart=on-failure",
    `RestartSec=${unit.pollMinutes * 60}`,
    `RestartPreventExitStatus=${USAGE_ERROR}`,
    `StandardOutput=append:${log}`,
    `StandardError=append:${log}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function xml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function entry(key: string, value: string, indent: string): readonly string[] {
  return [`${indent}<key>${key}</key>`, `${indent}<string>${xml(value)}</string>`];
}

export function launchAgent(unit: Unit): string {
  const args = [unit.node, unit.cli, "dispatch", unit.project, "--service"];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    ...entry("Label", agentLabel(unit.project), "  "),
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...args.map((a) => `    <string>${xml(a)}</string>`),
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...entry("FACTORY_HOME", unit.home, "    "),
    ...entry("PATH", unit.path, "    "),
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>ThrottleInterval</key>",
    `  <integer>${unit.pollMinutes * 60}</integer>`,
    ...entry("StandardOutPath", logFile(unit), "  "),
    ...entry("StandardErrorPath", logFile(unit), "  "),
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function servesHome(platform: NodeJS.Platform, text: string, home: string): boolean {
  const mark = platform === "darwin" ? entry("FACTORY_HOME", home, "    ").join("\n") : homeLine(home);
  return text.includes(`\n${mark}\n`);
}

export function unitText(platform: NodeJS.Platform, unit: Unit): string {
  return platform === "darwin" ? launchAgent(unit) : systemdUnit(unit);
}
