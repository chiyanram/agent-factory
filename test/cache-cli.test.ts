import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cacheCommand, type CacheHost } from "../src/cache-cli.js";
import { lock } from "../src/core/dispatch/pass-lock.js";
import type { PlanRead } from "../src/core/ready/plan.js";
import { fakeBox } from "./fake-box.js";
import { tempDir } from "./temp.js";

let home = "";
beforeEach(() => {
  home = tempDir("factory-cache-cli-");
  mkdirSync(join(home, "projects"), { recursive: true });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function planWith(cache: string | undefined): PlanRead {
  return {
    kind: "ok",
    value: {
      gate: "local",
      plan: {
        kind: "ready",
        records: join(home, "records"),
        project: {
          gate: { kind: "local", verify: ["make", "verify"] },
          ready: { programs: ["make"], timeoutSeconds: 60, testFiles: [], judgeFiles: [] },
          egress: { allow: ["repo.maven.apache.org"] },
        },
        setup: {
          project: "ledger",
          box: fakeBox({}).box,
          image: { kind: "none" },
          egress: async () => ({ kind: "own" }),
          repo: join(home, "clone"),
          env: {},
          runsDir: join(home, "box-runs"),
          ...(cache === undefined ? {} : { cache }),
        },
      },
    },
  };
}

function host(plan: PlanRead): CacheHost {
  return {
    home,
    env: {},
    plan: async () => plan,
    gitHost: async () => ({ kind: "failed", reason: "no git host in this test" }),
    now: () => 0,
  };
}

async function said(plan: PlanRead): Promise<{ readonly code: number; readonly err: string }> {
  let err = "";
  const code = await cacheCommand("ledger", host(plan), { out: () => undefined, err: (t) => (err += t) });
  return { code, err };
}

describe("box cache <project>", () => {
  it("refuses a project whose runner keeps no cache, and one whose project file has no cache section", async () => {
    expect((await said(planWith(undefined))).err).toContain("only the vm runner keeps a dependency cache");
    writeFileSync(join(home, "projects", "ledger.json"), "{}");
    const none = await said(planWith(join(home, "projects", "ledger", "cache")));
    expect(none).toMatchObject({ code: 1 });
    expect(none.err).toContain('the project file has no "cache" section');
  });

  it("starts nothing while a pass holds the project's lock", async () => {
    const held = await lock({ home, project: "ledger" });
    if (held.kind !== "held") throw new Error("lock");
    try {
      const busy = await said(planWith(join(home, "cache")));
      expect(busy.code).toBe(1);
      expect(busy.err).toContain("fill the cache when it ends");
    } finally {
      await held.release();
    }
  });
});
