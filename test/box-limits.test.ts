// The caps every box runs under: the settings keys, their defaults and the refusal of a value that is not one.

import { describe, expect, it } from "vitest";
import { boxCapsOf, DEFAULT_BOX_CAPS } from "../src/core/box/limits.js";
import { MACHINE_KEYS } from "../src/core/settings/variables.js";
import { hostBoxPlan } from "../src/dispatch-cli.js";
import type { Io } from "../src/cli-common.js";

describe("box caps", () => {
  it("caps every box by default: memory with no swap, CPUs, processes and the size of its HOME", () => {
    expect(DEFAULT_BOX_CAPS).toEqual({ memoryMiB: 8192, swapMiB: 0, cpus: 4, pids: 4096, homeMiB: 1024 });
    expect(boxCapsOf({})).toEqual({ kind: "ok", value: DEFAULT_BOX_CAPS });
  });

  it("reads each cap from its key", () => {
    const env = {
      FACTORY_BOX_MEMORY_MIB: "4096",
      FACTORY_BOX_SWAP_MIB: "1024",
      FACTORY_BOX_CPUS: "2",
      FACTORY_BOX_PIDS: "2048",
      FACTORY_BOX_HOME_MIB: "512",
    };
    expect(boxCapsOf(env)).toEqual({
      kind: "ok",
      value: { memoryMiB: 4096, swapMiB: 1024, cpus: 2, pids: 2048, homeMiB: 512 },
    });
  });

  it.each([
    ["FACTORY_BOX_MEMORY_MIB", "0"],
    ["FACTORY_BOX_MEMORY_MIB", "8g"],
    ["FACTORY_BOX_MEMORY_MIB", "100"],
    ["FACTORY_BOX_SWAP_MIB", "-1"],
    ["FACTORY_BOX_CPUS", "1.5"],
    ["FACTORY_BOX_CPUS", "0"],
    ["FACTORY_BOX_PIDS", "10"],
    ["FACTORY_BOX_HOME_MIB", ""],
  ])("refuses %s=%j, naming the key, so no box starts uncapped", (name, value) => {
    expect(boxCapsOf({ [name]: value })).toEqual({ kind: "failed", reason: expect.stringContaining(name) });
  });

  it("takes no swap as a cap of 0", () => {
    expect(boxCapsOf({ FACTORY_BOX_SWAP_MIB: "0" })).toMatchObject({ kind: "ok", value: { swapMiB: 0 } });
  });

  it("names each cap as a cap-class settings key, so a file layer sets it too", () => {
    const keys = MACHINE_KEYS.filter((k) => k.id.startsWith("box."));
    expect(keys.map((k) => [k.id, k.env, k.class])).toEqual([
      ["box.memoryMiB", "FACTORY_BOX_MEMORY_MIB", "cap"],
      ["box.swapMiB", "FACTORY_BOX_SWAP_MIB", "cap"],
      ["box.cpus", "FACTORY_BOX_CPUS", "cap"],
      ["box.pids", "FACTORY_BOX_PIDS", "cap"],
      ["box.homeMiB", "FACTORY_BOX_HOME_MIB", "cap"],
    ]);
    const memory = keys[0];
    expect(memory?.check(8192)).toBe("");
    expect(memory?.check(0)).not.toBe("");
    expect(keys[1]?.check(0)).toBe("");
  });
});

describe("the box plan a pass runs", () => {
  it("refuses every run while a cap holds a value that is not one, before any box or proxy starts", async () => {
    const calls: string[] = [];
    const io: Io = {
      env: { FACTORY_BOX_MEMORY_MIB: "lots" },
      out: () => undefined,
      err: () => undefined,
      readSecret: async () => "",
      readStdin: async () => "",
      system: {
        platform: "linux",
        uid: 1000,
        gid: 1000,
        run: async (c) => (calls.push(c.bin), { code: 1, stdout: "", stderr: "" }),
        interactive: async () => 0,
        background: async () => ({ kind: "ok", value: 1 }),
        agent: async () => ({ code: 1, stdout: "", stderr: "" }),
      },
    };
    expect(await hostBoxPlan(io, "/nowhere", "ledger")).toEqual({
      kind: "failed",
      reason: 'FACTORY_BOX_MEMORY_MIB must be a whole number from 256 to 1048576, got "lots"',
    });
    expect(calls).toEqual([]);
  });
});
