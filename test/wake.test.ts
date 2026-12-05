import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { clearWake, sleeper, sleepOrWake, wake, wakeFile, WAKE_STEP_MS } from "../src/core/dispatch/wake.js";
import { tempDir } from "./temp.js";

let home = "";
beforeEach(() => {
  home = tempDir("factory-wake-");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const where = () => ({ home, project: "ledger" });

describe("waking a sleeping service loop (#999)", () => {
  it("sleeps the whole wait in short steps when nothing wakes it", async () => {
    const slept: number[] = [];
    const how = await sleepOrWake({ ...where(), ms: 5000, sleep: async (ms) => void slept.push(ms) });
    expect(how).toBe("slept");
    expect(slept).toEqual([WAKE_STEP_MS, WAKE_STEP_MS, 1000]);
  });

  it("ends the wait at the step after a door wrote the wake file, and removes the file", async () => {
    const slept: number[] = [];
    const how = await sleepOrWake({
      ...where(),
      ms: 60_000,
      sleep: async (ms) => {
        slept.push(ms);
        if (slept.length === 2) {
          await wake(where());
        }
      },
    });
    expect(how).toBe("woken");
    expect(slept).toEqual([WAKE_STEP_MS, WAKE_STEP_MS]);
    expect(existsSync(wakeFile(home, "ledger"))).toBe(false);
  });

  it("a wake written before the wait starts ends it at once; clearing removes a file nobody read", async () => {
    await wake(where());
    const slept: number[] = [];
    expect(await sleepOrWake({ ...where(), ms: 60_000, sleep: async (ms) => void slept.push(ms) })).toBe("woken");
    expect(slept).toEqual([]);
    await wake(where());
    await clearWake(where());
    expect(existsSync(wakeFile(home, "ledger"))).toBe(false);
    await clearWake(where());
  });

  it("a wake file that cannot be removed wakes nobody, so no wait turns into no wait (P7)", async () => {
    mkdirSync(wakeFile(home, "ledger"), { recursive: true });
    const slept: number[] = [];
    expect(await sleepOrWake({ ...where(), ms: 3000, sleep: async (ms) => void slept.push(ms) })).toBe("slept");
    expect(slept).toEqual([WAKE_STEP_MS, 1000]);
    await clearWake(where());
    await wake(where());
    expect(existsSync(wakeFile(home, "ledger"))).toBe(true);
  });

  it("only a service's wait that is not firm ends early; a firm wait and a loop by hand sleep it whole", async () => {
    const slept: number[] = [];
    const timer = async (ms: number): Promise<void> => void slept.push(ms);
    await wake(where());
    await sleeper({ ...where(), service: true, timer })(60_000, true);
    await sleeper({ ...where(), service: false, timer })(60_000, false);
    expect(slept).toEqual([60_000, 60_000]);
    expect(existsSync(wakeFile(home, "ledger"))).toBe(true);
    await sleeper({ ...where(), service: true, timer })(60_000, false);
    expect(slept).toEqual([60_000, 60_000]);
    expect(existsSync(wakeFile(home, "ledger"))).toBe(false);
  });
});
