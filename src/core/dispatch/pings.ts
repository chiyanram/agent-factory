// pings — the steps that record and then ping. A ping only informs: one that fails is printed, and the pass goes on
// (informed). A turn is recorded first, and a ping goes out only for a turn that was recorded, so each ping goes once;
// a turn line that cannot be written sends no ping, and the next pass tries again (turnPinged).

import type { Done } from "../forge/api.js";
import type { Ping } from "../notify.js";
import { whoseTurn } from "./next-step.js";
import { at, number, where } from "./pass-ticket.js";
import { record } from "./records.js";
import type { Action } from "./table.js";
import type { Read } from "./state.js";
import type { TickSetup } from "./tick.js";
import { turnPing, turnStep } from "./turn-ping.js";

export async function informed(setup: TickSetup, message: Ping): Promise<Done> {
  const sent = await setup.notify(message);
  if (sent.kind === "failed") {
    setup.log(`${message.ticket}: the ping did not go out (the forge note is the record): ${sent.reason}`);
  }
  return { kind: "ok" };
}

export async function turnPinged(setup: TickSetup, d: Read & { readonly action: Action }): Promise<void> {
  const step = turnStep(d.state.runs, whoseTurn(d.action).lane);
  if (step.record === "none") {
    return;
  }
  const kept = await record({ where: where(setup, d.state), event: { at: at(setup), kind: "turn", to: step.record } });
  if (kept.kind === "failed") {
    setup.log(`${d.state.ticket}: the turn was not recorded, so no ping went out: ${kept.reason}`);
    return;
  }
  if (step.ping) {
    await informed(setup, turnPing({ state: d.state, action: d.action, change: number(d.state) }));
  }
}
