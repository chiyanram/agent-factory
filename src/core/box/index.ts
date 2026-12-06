// index — opens the box FACTORY_BOX names (#112). Setup and the dispatcher call openBox before any run, and a refusal
// stops them: no run starts with no working box (S7). Each place's Box is passed in, so the vm runner (vm.ts) and the
// srt runner (srt.ts) plug in here without a change to any caller.

import { chooseBox, startGate, type Found, type Opened } from "./choose.js";
import type { Box, BoxPlace } from "./types.js";

export type {
  Box,
  BoxPlace,
  BoxLabels,
  BoxSpec,
  Command,
  Copy,
  Done,
  Input,
  NoImage,
  PinnedImage,
  Probe,
  Ran,
  Session,
  Started,
} from "./types.js";
export { chooseBox, pinImage, startGate, type BoxChoice, type Opened, type Pin } from "./choose.js";
export { NO_IMAGE } from "./types.js";
export { vmBox, type Docker, type VmBoxSetup } from "./vm.js";
export { srtBox, type SrtBoxSetup } from "./srt.js";
export { SRT_VERSION, srtPolicy, type SrtEgress, type SrtHost } from "./srt-plan.js";
export { hostDocker } from "./docker.js";
export { removeOrphans, type Alive, type Orphans } from "./orphans.js";
export { boxCapsOf, DEFAULT_BOX_CAPS, type BoxCaps } from "./limits.js";
export { buildBox, readBoxFile, type Built } from "./built.js";
export type { Owner } from "./vm-plan.js";

async function find(place: BoxPlace, boxes: readonly Box[]): Promise<Found> {
  const box = boxes.find((b) => b.place === place);
  return box === undefined ? { kind: "none" } : { kind: "found", box, probe: await box.probe() };
}

export async function openBox(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly boxes: readonly Box[];
}): Promise<Opened> {
  const choice = chooseBox(input.env);
  const found: Found = choice.kind === "chosen" ? await find(choice.place, input.boxes) : { kind: "none" };
  return startGate({ choice, found });
}
