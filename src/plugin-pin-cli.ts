// plugin-pin-cli — `agent-factory plugin update <project> <name@marketplace> [<commit>]`
// (docs/explanation/architecture.md section 5 "Plugins": updating is deliberate). It fetches the marketplace's clone
// (or takes the given commit, and fetches a full commit the clone lacks), copies the plugin into the store by its hash
// and shows what changes against the pin. Then it runs config check and reads the process of the project's plugins with
// the new version in. Only when that passes does it move the pin (ADR-0027).

import { changedFiles, fetchListed, folderCounts, listedRef, type Fetched } from "./core/process/fetch.js";
import { readPins, storeDir, treeHash, writePins, type Pin, type Pins } from "./core/process/pins.js";
import { refText, type PluginRef } from "./core/process/plugins.js";
import { checkProblems } from "./settings-cli.js";

export type PinIo = {
  readonly env: NodeJS.ProcessEnv;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly home: string;
};

function fail(io: PinIo, reason: string): number {
  io.err(`agent-factory plugin update: ${reason}\n`);
  return 1;
}

function pinLine(pin: Pin | undefined): string {
  return pin === undefined
    ? "not pinned"
    : `${pin.commit.slice(0, 12)} ${pin.version || "(no version)"} sha256:${pin.sha256.slice(0, 12)}`;
}

async function changeLines(
  io: PinIo,
  ref: PluginRef,
  before: Pin | undefined,
  after: Fetched,
): Promise<readonly string[]> {
  if (before === undefined) {
    return folderCounts(after.files);
  }
  const hash = await treeHash(storeDir(io.home, ref, before.sha256));
  return changedFiles(hash.kind === "ok" ? hash.value.files : [], after.files);
}

async function showChange(io: PinIo, ref: PluginRef, before: Pin | undefined, after: Fetched): Promise<void> {
  const lines = await changeLines(io, ref, before, after);
  io.out(`${refText(ref)}: ${pinLine(before)} -> ${pinLine(after)}\n`);
  io.out(lines.length === 0 ? "no file changes\n" : lines.map((l) => `${l}\n`).join(""));
}

async function checked(io: PinIo, project: string): Promise<readonly string[]> {
  const problems = await checkProblems(io, project);
  return problems.kind === "ok"
    ? problems.value.filter((p) => p.level === "error").map((p) => p.text)
    : [problems.reason];
}

type Move = {
  readonly project: string;
  readonly ref: PluginRef;
  readonly pins: Pins;
  readonly before: Pin | undefined;
  readonly f: Fetched;
};

async function checkedPin(io: PinIo, m: Move): Promise<number> {
  await showChange(io, m.ref, m.before, m.f);
  const pin: Pin = { commit: m.f.commit, version: m.f.version, sha256: m.f.sha256 };
  const errors = await checked(io, m.project);
  if (errors.length > 0) {
    io.err(errors.map((e) => `error: ${e}\n`).join(""));
    return fail(io, `the check failed; the pin stays at ${pinLine(m.before)}`);
  }
  const written = await writePins(io.home, m.project, { ...m.pins, [refText(m.ref)]: pin });
  return written.kind === "ok"
    ? (io.out(`pinned ${refText(m.ref)} at ${pinLine(pin)}; the next ticket uses it\n`), 0)
    : fail(io, written.reason);
}

async function moved(io: PinIo, project: string, ref: PluginRef, f: Fetched): Promise<number> {
  const pins = await readPins(io.home, project);
  if (pins.kind === "failed") {
    return fail(io, pins.reason);
  }
  const before = pins.value[refText(ref)];
  if (before?.sha256 === f.sha256 && before.commit === f.commit) {
    io.out(`${refText(ref)} is already pinned at ${pinLine(before)}\n`);
    return 0;
  }
  return checkedPin(io, { project, ref, pins: pins.value, before, f });
}

export async function pinUpdate(io: PinIo, project: string, word: string, commit: string | undefined): Promise<number> {
  const ref = await listedRef({ home: io.home, env: io.env, project, word });
  if (ref.kind === "failed") {
    return fail(io, ref.reason);
  }
  const got = await fetchListed({ home: io.home, env: io.env, ref: ref.value, commit });
  return got.kind === "failed" ? fail(io, got.reason) : moved(io, project, ref.value, got.value);
}
