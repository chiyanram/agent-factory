import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Call, Runner } from "../src/core/forge/api.js";
import { HEAVY_LOCK } from "../src/core/dispatch/heavy.js";
import { orphanRunners, sweepAtStart } from "../src/core/dispatch/sweep.js";
import { takeLock } from "../src/core/lock.js";
import { tempDir } from "./temp.js";

let home = "";
beforeEach(() => {
  home = tempDir("factory-sweep-");
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function runFolders(): string {
  const runs = join(home, "box-runs");
  for (const name of ["box-a1b2c3", "box-d4e5f6", "writer-x1y2z3"]) {
    mkdirSync(join(runs, name, "code"), { recursive: true });
    writeFileSync(join(runs, name, "code", "build.gradle"), "");
  }
  return runs;
}

describe("sweepAtStart: what a dead run left, removed when the orchestrator starts", () => {
  it("removes every ready-check and verifier folder, keeps an implementer's run folder, and says what it removed", async () => {
    const runs = runFolders();
    const lines: string[] = [];
    await sweepAtStart({ home, boxes: "none", log: (l) => lines.push(l) });
    expect(readdirSync(runs)).toEqual(["writer-x1y2z3"]);
    expect(lines).toEqual([
      `removed the stale run folder ${join(runs, "box-a1b2c3")}`,
      `removed the stale run folder ${join(runs, "box-d4e5f6")}`,
    ]);
  });

  it("removes no folder while another heavy run holds the machine's slot, and says why", async () => {
    const runs = runFolders();
    const held = await takeLock(join(home, HEAVY_LOCK));
    const lines: string[] = [];
    await sweepAtStart({ home, boxes: "none", log: (l) => lines.push(l) });
    expect(readdirSync(runs).toSorted()).toEqual(["box-a1b2c3", "box-d4e5f6", "writer-x1y2z3"]);
    expect(lines).toEqual([
      `stale run folders not removed: another heavy run (pid ${process.pid}) is running on this machine`,
    ]);
    if (held.kind === "held") {
      await held.release();
    }
  });

  it("gives the heavy-run slot back once it has swept", async () => {
    runFolders();
    await sweepAtStart({ home, boxes: "none", log: () => undefined });
    expect((await takeLock(join(home, HEAVY_LOCK))).kind).toBe("held");
  });

  it("removes the orphan runners first, and says nothing when no run left anything", async () => {
    const order: string[] = [];
    await sweepAtStart({ home, boxes: async () => void order.push("runners"), log: (l) => order.push(l) });
    expect(order).toEqual(["runners"]);
    expect(existsSync(join(home, "box-runs"))).toBe(false);
  });
});

describe("orphanRunners: only the vm runner has containers to remove", () => {
  function docker(): { readonly calls: Call[]; readonly run: Runner } {
    const calls: Call[] = [];
    return {
      calls,
      run: async (c) => {
        calls.push(c);
        return { code: 0, stdout: "", stderr: "" };
      },
    };
  }

  it("asks docker for the labelled runners on the vm runner", async () => {
    const fake = docker();
    const sweep = orphanRunners({
      env: { FACTORY_BOX: "vm" },
      docker: { run: fake.run, bin: "docker", env: {} },
      log: () => undefined,
    });
    expect(sweep).not.toBe("none");
    await (sweep === "none" ? Promise.resolve() : sweep());
    expect(fake.calls.map((c) => c.args[0])).toEqual(["ps"]);
  });

  it.each([["srt"], ["none"], [""]])("calls no docker when FACTORY_BOX is %j", (place) => {
    const fake = docker();
    const sweep = orphanRunners({
      env: { FACTORY_BOX: place },
      docker: { run: fake.run, bin: "docker", env: {} },
      log: () => undefined,
    });
    expect(sweep).toBe("none");
    expect(fake.calls).toEqual([]);
  });
});
