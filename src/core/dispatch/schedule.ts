// schedule — the brakes on new runs in a pass. No run starts while the project is at its day cap or its window share
// (caps.ts): the pass holds every run, says why once in the log, and pings once per notice. No run starts outside the
// project's run hours (hours.ts): the pass holds every run, and runHoursEnd tells the person when to run it again. Under a
// loop run as a service nobody runs it again: the words say the service tries again (againWords in caps.ts).

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { number } from "./pass-ticket.js";
import { informed } from "./pings.js";
import { againWords, heldWords, projectStop, type Stop } from "./caps.js";
import { openAt } from "./hours.js";
import { settingName } from "../settings/machine.js";
import { readSpends } from "./usage.js";
import type { Later, Ran, TickSetup } from "./tick.js";

async function stopNow(setup: TickSetup): Promise<Stop> {
  const { day, window } = setup.caps;
  const set = [day.usd, day.tokens, window.tokens, window.machineTokens].some((l) => l !== "none");
  if (!set) {
    return { kind: "go" };
  }
  const project = await readSpends({ home: setup.home, project: setup.project });
  const machine = window.machineTokens === "none" ? project : await readSpends({ home: setup.home });
  return projectStop({ project: project.runs, machine: machine.runs, now: setup.now(), caps: setup.caps });
}

async function noticed(setup: TickSetup, stop: Extract<Stop, { kind: "stop" }>, first: Later): Promise<void> {
  const path = join(setup.home, "runs", setup.project, "caps-notice.json");
  const before = await readFile(path, "utf8").catch(() => "");
  const key = JSON.stringify({ notice: stop.notice });
  if (before === key) {
    return;
  }
  await writeFile(path, key, { mode: 0o600 }).catch(() => undefined);
  await informed(setup, { kind: "paused", ticket: first.state.ticket, change: number(first.state), why: stop.why });
}

export async function paused(setup: TickSetup, runs: readonly Later[], ran: Ran[]): Promise<boolean> {
  const [first] = runs;
  const stop = first === undefined ? ({ kind: "go" } as const) : await stopNow(setup);
  if (stop.kind === "go" || first === undefined) {
    return false;
  }
  const why = heldWords(stop, setup.project, setup.service);
  setup.log(`no new runs: ${why}`);
  await noticed(setup, stop, first);
  for (const { state, action } of runs) {
    ran.push({ ticket: state.ticket, action, result: { kind: "unavailable", reason: why }, held: true });
  }
  return true;
}

const OUTSIDE_HOURS = "held: outside";

export function runHoursEnd(setup: Pick<TickSetup, "project" | "caps" | "service">, ran: readonly Ran[]): string {
  const hours = setup.caps.runHours;
  const held = ran.some((r) => r.result.kind === "unavailable" && r.result.reason.startsWith(OUTSIDE_HOURS));
  return held && hours !== "any"
    ? `run hours are ${hours.text} UTC; ${againWords(setup.project, setup.service)} then`
    : "none";
}

export function closed(setup: TickSetup, runs: readonly Later[], ran: Ran[]): boolean {
  const hours = setup.caps.runHours;
  if (runs.length === 0 || hours === "any" || openAt(hours, setup.now())) {
    return false;
  }
  const why = `the run hours ${hours.text} (UTC, ${settingName("runHours")})`;
  setup.log(`no new runs: outside ${why}`);
  for (const { state, action } of runs) {
    ran.push({
      ticket: state.ticket,
      action,
      result: { kind: "unavailable", reason: `${OUTSIDE_HOURS} ${why}` },
      held: true,
    });
  }
  return true;
}
