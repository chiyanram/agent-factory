// service-cli — `agent-factory setup service <project> [remove]`: a person installs the project's orchestrator loop
// as a service of their own user, so it is back after a reboot and after a failed exit (core/service/unit.ts has the
// unit and why it holds what it holds). A person runs it; the coordinator's wall denies every `agent-factory setup`.
//
// Install asks the service manager first, then writes the unit and starts it: on Linux `systemctl --user`
// daemon-reload, enable and restart; on macOS `launchctl` bootout, which may find nothing, a wait until the old
// service is gone, then bootstrap. Run again it rewrites the unit and restarts the service. A step that fails before
// the write is a refusal and leaves nothing; one that fails after it says the unit is written and may not be running.
// Remove asks the service manager too and keeps the unit when the service cannot be stopped, so it never says
// "removed" over a loop that still runs. Neither runs sudo or writes a script.
//
// The unit is written from the settings the service will read: the file layers alone, with none of the installing
// shell's settings variables (each FACTORY_* but FACTORY_HOME, and each variable a settings key reads). A setting only
// this shell holds would be lost in silence, so install names each one: with its key, and those no key holds apart.
// The service manager opens the log before the loop starts and makes no folder for it, so install makes the project's
// runs folder and the log, private to the user as the loop makes them. On Linux a user's services stop at logout and
// do not start at boot unless lingering is on for the user; only root can turn it on, so install says so and prints
// the one command.
//
// Whether a service's loop is running is read from the loop's own lock (orchestrator-loop.ts), not from the service
// manager: one check for both platforms, true for a loop a door started too. A unit that serves another factory home
// has its lock there, so the status line says that and reads no lock.
//
// `setup service door-discord` installs the Discord door the same way (unit.ts, ADR-0032 V4): it reads no project
// file, and names each shell setting the door would not see. Whether the door runs is the service manager's answer
// (systemctl --user is-active, launchctl print), since the door holds no lock. Setup status fails while lingering is
// off and a unit is installed, because that unit does not start at boot.

import { chmod, mkdir, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as later } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { factoryHome, type Io } from "./cli-common.js";
import { loopRunning } from "./core/dispatch/orchestrator-loop.js";
import type { Result } from "./core/forge/api.js";
import { projectPath, runSettings } from "./core/project.js";
import { MACHINE_KEYS } from "./core/settings/variables.js";
import {
  agentLabel,
  DOOR,
  doorUnit,
  logFile,
  projectOf,
  servesHome,
  unitFile,
  unitFolder,
  unitName,
  unitText,
  unwritable,
  type Host,
  type Unit,
} from "./core/service/unit.js";
import { plainName } from "./core/spec.js";
import { dispatchSettings } from "./dispatch-cli.js";

export const SERVICE_USAGE = "usage: agent-factory setup service <project>|door-discord [remove]\n";

export type Self = { readonly node: string; readonly cli: string };
export type Pause = (ms: number) => Promise<unknown>;

const SELF: Self = { node: process.execPath, cli: join(dirname(fileURLToPath(import.meta.url)), "cli.js") };
const GONE_CHECKS = 20;
const GONE_PAUSE_MS = 250;

type Input = {
  readonly positionals: readonly string[];
  readonly io: Io;
  readonly userHome: string;
  readonly self?: Self;
  readonly pause?: Pause;
};

type Place = { readonly host: Host; readonly project: string; readonly file: string; readonly home: string };
type Step = { readonly bin: string; readonly args: readonly string[]; readonly must: boolean };
type Ctx = { readonly place: Place; readonly io: Io; readonly self: Self; readonly pause: Pause };

function shapeOf(positionals: readonly string[]): { readonly project: string; readonly remove: boolean } | "usage" {
  const [, project = "", last] = positionals;
  const fits = positionals.length === 2 || (positionals.length === 3 && last === "remove");
  return fits ? { project, remove: last === "remove" } : "usage";
}

function placeOf(io: Io, userHome: string, project: string): Result<Place> {
  if (!plainName(project)) {
    return { kind: "failed", reason: `${JSON.stringify(project)} is not a plain project name` };
  }
  const home = factoryHome(io.env);
  if (home.kind === "refused") {
    return { kind: "failed", reason: home.reason };
  }
  const host: Host = { platform: io.system.platform, userHome, env: io.env };
  const file = unitFile(host, project);
  return file === "none"
    ? { kind: "failed", reason: `a service runs under systemd on Linux or launchd on macOS, not on ${host.platform}` }
    : { kind: "ok", value: { host, project, file, home: home.path } };
}

function mac(place: Place): boolean {
  return place.host.platform === "darwin";
}

function target(place: Place, uid: number): string {
  return `gui/${uid}/${agentLabel(place.project)}`;
}

function probe(place: Place, uid: number): Step {
  return mac(place)
    ? { bin: "launchctl", args: ["print", `gui/${uid}`], must: true }
    : { bin: "systemctl", args: ["--user", "show-environment"], must: true };
}

function systemctl(must: boolean, ...args: readonly string[]): Step {
  return { bin: "systemctl", args: ["--user", ...args], must };
}

async function exitOf(io: Io, step: Step): Promise<{ readonly code: number; readonly said: string }> {
  const exit = await io.system.run({ bin: step.bin, args: step.args, stdin: "", env: io.env });
  return { code: exit.code, said: exit.stderr.trim() === "" ? `exit ${exit.code}` : exit.stderr.trim() };
}

async function ran(io: Io, steps: readonly Step[]): Promise<Result<true>> {
  for (const step of steps) {
    const exit = await exitOf(io, step);
    if (step.must && exit.code !== 0) {
      return { kind: "failed", reason: `\`${step.bin} ${step.args.join(" ")}\` failed: ${exit.said}` };
    }
  }
  return { kind: "ok", value: true };
}

async function answers({ place, io }: Ctx): Promise<Result<true>> {
  const asked = await ran(io, [probe(place, io.system.uid)]);
  return asked.kind === "ok"
    ? asked
    : { kind: "failed", reason: `the service manager does not answer for this user: ${asked.reason}` };
}

async function unloaded({ place, io, pause }: Ctx): Promise<Result<true>> {
  const name = target(place, io.system.uid);
  await exitOf(io, { bin: "launchctl", args: ["bootout", name], must: false });
  for (let check = 0; check < GONE_CHECKS; check += 1) {
    if ((await exitOf(io, { bin: "launchctl", args: ["print", name], must: false })).code !== 0) {
      return { kind: "ok", value: true };
    }
    await pause(GONE_PAUSE_MS);
  }
  return { kind: "failed", reason: `launchd still holds ${name} after \`launchctl bootout\`` };
}

async function started(ctx: Ctx): Promise<Result<true>> {
  const { place, io } = ctx;
  if (!mac(place)) {
    const unit = unitName(place.project);
    return ran(io, [
      systemctl(true, "daemon-reload"),
      systemctl(true, "enable", unit),
      systemctl(true, "restart", unit),
    ]);
  }
  const gone = await unloaded(ctx);
  const load: Step = { bin: "launchctl", args: ["bootstrap", `gui/${io.system.uid}`, place.file], must: true };
  return gone.kind === "ok" ? ran(io, [load]) : gone;
}

async function stopped(ctx: Ctx): Promise<Result<true>> {
  return mac(ctx.place)
    ? unloaded(ctx)
    : ran(ctx.io, [systemctl(true, "disable", "--now", unitName(ctx.place.project))]);
}

function shellOnly(name: string): boolean {
  const setting = name.startsWith("FACTORY_") || MACHINE_KEYS.some((key) => key.env === name);
  return setting && name !== "FACTORY_HOME";
}

function withoutShell(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !shellOnly(name)));
}

type Lost = { readonly keyed: readonly string[]; readonly unkeyed: readonly string[] };

function lostOf(shell: NodeJS.ProcessEnv, service: NodeJS.ProcessEnv): Lost {
  const names = Object.keys(shell)
    .filter((name) => shellOnly(name) && shell[name] !== undefined && shell[name] !== service[name])
    .toSorted();
  const keyOf = (name: string): string => MACHINE_KEYS.find((key) => key.env === name)?.id ?? "";
  return {
    keyed: names.filter((name) => keyOf(name) !== "").map((name) => `${name} (key ${keyOf(name)})`),
    unkeyed: names.filter((name) => keyOf(name) === ""),
  };
}

type Plan = { readonly unit: Unit; readonly lost: Lost };
type Read = { readonly poll: number; readonly lost: Lost };

async function readAs(place: Place, env: NodeJS.ProcessEnv): Promise<Result<NodeJS.ProcessEnv>> {
  const read = await runSettings({ home: place.home, project: place.project, env });
  return read.kind === "ok" ? { kind: "ok", value: read.value.env } : read;
}

async function textOf(file: string): Promise<string | undefined> {
  return readFile(file, "utf8").catch(() => undefined);
}

async function settingsOf(place: Place, io: Io): Promise<Result<Read>> {
  const path = projectPath(place.home, place.project);
  if ((await textOf(path)) === undefined) {
    return { kind: "failed", reason: `no project file ${path}; run agent-factory init in the project's clone` };
  }
  const service = await readAs(place, withoutShell(io.env));
  if (service.kind === "failed") {
    return service;
  }
  const shell = await readAs(place, io.env);
  const settings = dispatchSettings(service.value);
  return "kind" in settings
    ? { kind: "failed", reason: settings.reason }
    : {
        kind: "ok",
        value: { poll: settings.poll, lost: lostOf(shell.kind === "ok" ? shell.value : io.env, service.value) },
      };
}

function doorPlan({ place, io, self }: Ctx): Result<Plan> {
  const unit = doorUnit({ ...self, home: place.home, path: io.env.PATH ?? "" });
  const refused = unwritable(place.host.platform, unit);
  const lost = lostOf(io.env, withoutShell(io.env));
  return refused === "" ? { kind: "ok", value: { unit, lost } } : { kind: "failed", reason: refused };
}

async function planOf(ctx: Ctx): Promise<Result<Plan>> {
  const { place, io, self } = ctx;
  if (place.project === DOOR) {
    return doorPlan(ctx);
  }
  const read = await settingsOf(place, io);
  if (read.kind === "failed") {
    return read;
  }
  const { project, home } = place;
  const unit: Unit = { ...self, project, home, path: io.env.PATH ?? "", pollMinutes: read.value.poll };
  const refused = unwritable(place.host.platform, unit);
  return refused === "" ? { kind: "ok", value: { unit, lost: read.value.lost } } : { kind: "failed", reason: refused };
}

type Linger = "on" | "off" | "unknown";

const LINGER: Readonly<Record<string, Linger>> = { yes: "on", no: "off" };

async function lingering(io: Io): Promise<Linger> {
  const args = ["show-user", String(io.system.uid), "--property=Linger", "--value"];
  const exit = await io.system.run({ bin: "loginctl", args, stdin: "", env: io.env });
  const said = exit.code === 0 ? exit.stdout.trim() : "";
  return Object.hasOwn(LINGER, said) ? (LINGER[said] ?? "unknown") : "unknown";
}

function lingerOff(io: Io): string {
  return `lingering is off for this user, so its services stop at logout and do not start at boot; a person with sudo runs: sudo loginctl enable-linger ${io.system.uid}`;
}

function lostLines(place: Place, lost: Lost): readonly string[] {
  const dropIn = mac(place) ? "" : `; a drop-in can hold one: systemctl --user edit ${unitName(place.project)}`;
  const keyed = `set only in this shell, so the service does not see: ${lost.keyed.join(", ")}; put each key in the project file: agent-factory config set ${place.project} <key> <value>`;
  const unkeyed = `set in this shell with no settings key, so the service does not get: ${lost.unkeyed.join(", ")}${dropIn}`;
  return [...(lost.keyed.length === 0 ? [] : [keyed]), ...(lost.unkeyed.length === 0 ? [] : [unkeyed])];
}

async function written(place: Place, text: string): Promise<Result<true>> {
  try {
    await mkdir(dirname(place.file), { recursive: true, mode: 0o700 });
    await writeFile(place.file, text, { mode: 0o600 });
    await chmod(place.file, 0o600);
    await mkdir(dirname(logFile(place)), { recursive: true, mode: 0o700 });
    await (await open(logFile(place), "a", 0o600)).close();
    return { kind: "ok", value: true };
  } catch (error: unknown) {
    return {
      kind: "failed",
      reason: `cannot write the unit: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

type Done = { readonly plan: Plan; readonly replaced: boolean };

async function prepared(ctx: Ctx): Promise<Result<Done>> {
  const asked = await answers(ctx);
  const plan = asked.kind === "ok" ? await planOf(ctx) : asked;
  if (plan.kind === "failed") {
    return { kind: "failed", reason: `refused: ${plan.reason}` };
  }
  const before = await textOf(ctx.place.file);
  const replaced = before !== undefined && !servesHome(ctx.place.host.platform, before, ctx.place.home);
  const wrote = await written(ctx.place, unitText(ctx.place.host.platform, plan.value.unit));
  return wrote.kind === "ok"
    ? { kind: "ok", value: { plan: plan.value, replaced } }
    : { kind: "failed", reason: `refused: ${wrote.reason}` };
}

async function installed(ctx: Ctx): Promise<Result<Done>> {
  const ready = await prepared(ctx);
  if (ready.kind === "failed") {
    return ready;
  }
  const up = await started(ctx);
  const left = `the unit is written (${ctx.place.file}) and may not be running: run this again, or remove it with \`agent-factory setup service ${ctx.place.project} remove\``;
  return up.kind === "ok" ? ready : { kind: "failed", reason: `failed: ${up.reason}; ${left}` };
}

async function warnings(ctx: Ctx, done: Done): Promise<readonly string[]> {
  const { place, io } = ctx;
  const other = `the unit that was there ran ${place.project} for another factory home; this one replaced it`;
  const linger = mac(place) || (await lingering(io)) !== "off" ? [] : [lingerOff(io)];
  return [...(done.replaced ? [other] : []), ...lostLines(place, done.plan.lost), ...linger];
}

function installedLines(place: Place, minutes: number): readonly string[] {
  if (place.project === DOOR) {
    return [
      `installed the service for the Discord door: ${place.file}`,
      `it runs \`agent-factory door discord\` and starts again after a failed exit; log ${logFile(place)}`,
      "`agent-factory setup status` shows what the service manager says of it",
      "",
    ];
  }
  return [
    `installed the service for ${place.project}: ${place.file}`,
    `it runs \`agent-factory dispatch ${place.project} --service\` and starts again after a failed exit, ${minutes} min apart at the least; log ${logFile(place)}`,
    "`agent-factory setup status` shows whether its loop is running",
    "",
  ];
}

async function install(ctx: Ctx): Promise<number> {
  const { place, io } = ctx;
  const done = await installed(ctx);
  if (done.kind === "failed") {
    io.err(`agent-factory setup service: ${done.reason}\n`);
    return 1;
  }
  io.out(installedLines(place, done.value.plan.unit.pollMinutes).join("\n"));
  for (const warning of await warnings(ctx, done.value)) {
    io.err(`agent-factory setup service: warning: ${warning}\n`);
  }
  return 0;
}

async function removed(ctx: Ctx): Promise<Result<true>> {
  const asked = await answers(ctx);
  const down = asked.kind === "ok" ? await stopped(ctx) : asked;
  if (down.kind === "failed") {
    return { kind: "failed", reason: `${down.reason}; the unit stays (${ctx.place.file})` };
  }
  await rm(ctx.place.file, { force: true });
  return ran(ctx.io, mac(ctx.place) ? [] : [systemctl(false, "daemon-reload")]);
}

async function remove(ctx: Ctx): Promise<number> {
  const { place, io } = ctx;
  if ((await textOf(place.file)) === undefined) {
    io.out(`no service is installed for ${place.project}\n`);
    return 0;
  }
  const gone = await removed(ctx);
  if (gone.kind === "failed") {
    io.err(`agent-factory setup service: failed: ${gone.reason}\n`);
    return 1;
  }
  io.out(`removed the service for ${place.project}: ${place.file}\n`);
  return 0;
}

function ctxOf(input: Input, place: Place): Ctx {
  return { place, io: input.io, self: input.self ?? SELF, pause: input.pause ?? later };
}

export async function serviceCommand(input: Input): Promise<number> {
  const { positionals, io, userHome } = input;
  const shape = shapeOf(positionals);
  if (shape === "usage") {
    io.err(SERVICE_USAGE);
    return 64;
  }
  const place = placeOf(io, userHome, shape.project);
  if (place.kind === "failed") {
    io.err(`agent-factory setup service: refused: ${place.reason}\n`);
    return 1;
  }
  return shape.remove ? remove(ctxOf(input, place.value)) : install(ctxOf(input, place.value));
}

async function unitLine(host: Host, home: string, project: string): Promise<string> {
  const text = await textOf(unitFile(host, project));
  if (text === undefined || !servesHome(host.platform, text, home)) {
    return `service ${project}: installed for another factory home`;
  }
  const pid = await loopRunning({ home, project });
  return pid === "none"
    ? `service ${project}: installed; its loop is not running`
    : `service ${project}: installed; its loop is running (pid ${pid})`;
}

function lingerLine(io: Io, state: Linger): string {
  const said: Readonly<Record<Linger, string>> = {
    on: "lingering is on for this user, so its services start at boot",
    off: lingerOff(io),
    unknown: "loginctl did not say whether lingering is on for this user",
  };
  return `service: ${said[state]}`;
}

async function launchdDoor(io: Io): Promise<string> {
  const label = `gui/${io.system.uid}/${agentLabel(DOOR)}`;
  const held = await exitOf(io, { bin: "launchctl", args: ["print", label], must: false });
  return `service ${DOOR}: installed; launchd ${held.code === 0 ? "holds it" : "does not hold it"}`;
}

async function systemdDoor(io: Io): Promise<string> {
  const args = ["--user", "is-active", unitName(DOOR)];
  const said = (await io.system.run({ bin: "systemctl", args, stdin: "", env: io.env })).stdout.trim();
  const state = said === "" ? "unknown" : said;
  const why = state === "active" ? "" : `; systemctl --user status ${unitName(DOOR)} says why`;
  return `service ${DOOR}: installed; systemd says it is ${state}${why}`;
}

async function doorLine(io: Io, host: Host): Promise<readonly string[]> {
  if ((await textOf(unitFile(host, DOOR))) === undefined) {
    return [];
  }
  return [host.platform === "darwin" ? await launchdDoor(io) : await systemdDoor(io)];
}

async function installedProjects(host: Host, folder: string): Promise<readonly string[]> {
  const files = await readdir(folder).catch(() => [] as string[]);
  return files
    .map((file) => projectOf(host.platform, file))
    .filter((project) => project !== "none" && plainName(project))
    .toSorted();
}

export type ServiceCheck = { readonly lines: readonly string[]; readonly ok: boolean };

export async function serviceCheck(io: Io, userHome: string): Promise<ServiceCheck> {
  const host: Host = { platform: io.system.platform, userHome, env: io.env };
  const folder = unitFolder(host);
  const home = factoryHome(io.env);
  if (folder === "none" || home.kind === "refused") {
    return { lines: [], ok: true };
  }
  const projects = await installedProjects(host, folder);
  const loops = await Promise.all(projects.map((project) => unitLine(host, home.path, project)));
  const lines = [...(await doorLine(io, host)), ...loops];
  if (lines.length === 0 || host.platform === "darwin") {
    return { lines, ok: true };
  }
  const state = await lingering(io);
  return { lines: [...lines, lingerLine(io, state)], ok: state !== "off" };
}

export async function serviceLines(io: Io, userHome: string): Promise<readonly string[]> {
  return (await serviceCheck(io, userHome)).lines;
}
