import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../src/app.js";
import { pinnedPlugins, pinsPath, readPins } from "../src/core/process/pins.js";
import { commitMarket, GIT_ENV, LANES, setUpMarket } from "./market.js";
import { tempDir } from "./temp.js";

let home = "";
beforeEach(() => {
  home = tempDir("factory-update-");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

type Run = { readonly code: number; readonly out: string; readonly err: string };
async function cli(argv: readonly string[]): Promise<Run> {
  let out = "";
  let err = "";
  const code = await runCli(argv, {
    env: { ...GIT_ENV, FACTORY_HOME: home },
    out: (t) => (out += t),
    err: (t) => (err += t),
    readSecret: async () => "",
    readStdin: async () => "",
    system: {
      platform: "linux",
      uid: process.getuid?.() ?? -1,
      gid: process.getgid?.() ?? -1,
      run: async () => ({ code: 1, stdout: "", stderr: "no CLI in this test" }),
      interactive: async () => 0,
      background: async () => ({ kind: "failed", reason: "no background in this test" }),
      agent: async () => ({ code: 127, stdout: "", stderr: "no agent CLI in this test" }),
    },
  });
  return { code, out, err };
}

const update = (...more: string[]) => cli(["plugin", "update", "ledger", "rulebook@chiyanram", ...more]);
const LANES_PATH = "plugins/rulebook/skills/flow/process/lanes.json";
const REVIEW_PATH = "plugins/rulebook/skills/crq/SKILL.md";

function pinOf(): Record<string, unknown> {
  return JSON.parse(readFileSync(pinsPath(home, "ledger"), "utf8"))["rulebook@chiyanram"];
}

describe("plugin update <project> <name@marketplace> (#232)", () => {
  it("AC-6 fetches the plugin into the home's store, shows it, checks it and pins it, with no eval", async () => {
    const first = setUpMarket(home);
    const r = await update();
    expect(r).toMatchObject({ code: 0, err: "" });
    expect(r.out).toContain(`rulebook@chiyanram: not pinned -> ${first.slice(0, 12)} 1.1.0 sha256:`);
    expect(r.out).toContain("+ 1 file in skills/flow\n");
    const pins = await readPins(home, "ledger");
    const sha256 = pins.kind === "ok" ? (pins.value["rulebook@chiyanram"]?.sha256 ?? "") : "";
    expect(pins).toEqual({ kind: "ok", value: { "rulebook@chiyanram": { commit: first, version: "1.1.0", sha256 } } });
    const dir = join(home, "plugins", "chiyanram", "rulebook", sha256);
    expect(readFileSync(join(dir, ".claude-plugin", "plugin.json"), "utf8")).toContain("rulebook");
    expect(await pinnedPlugins({ home, project: "ledger", env: GIT_ENV })).toMatchObject({
      kind: "ok",
      value: [{ dir }],
    });
    expect((await update()).out).toContain("already pinned");
  });

  it("a pinned plugin's process folder no longer gates a move: a lanes file that drops the floor still pins", async () => {
    const first = setUpMarket(home);
    await update();
    const loose = LANES.replaceAll('"approval": true', '"approval": false');
    expect(loose).not.toBe(LANES);
    const second = commitMarket(home, { [LANES_PATH]: loose });
    const moved = await update();
    expect(moved).toMatchObject({ code: 0, err: "" });
    expect(moved.out).toContain("~ skills/flow/process/lanes.json");
    expect(moved.out).toContain(`pinned rulebook@chiyanram at ${second.slice(0, 12)}`);
    const back = await update(first);
    expect(back.out).toContain(`-> ${first.slice(0, 12)}`);
  });

  it("AC-6 moves a change to a skill the review reads on config check alone, and refuses --reason", async () => {
    setUpMarket(home);
    await update();
    const second = commitMarket(home, { [LANES_PATH]: LANES, [REVIEW_PATH]: "the review's rubric" });
    expect((await update("--reason", "read by hand")).code).toBe(64);
    const moved = await update();
    expect(moved).toMatchObject({ code: 0, err: "" });
    expect(moved.out).toContain("+ skills/crq/SKILL.md");
    expect(pinOf()).toMatchObject({ commit: second });
    expect(pinOf()).not.toHaveProperty("proof");
  });

  it("AC-9 config check gives no warning about an eval proof", async () => {
    setUpMarket(home);
    await update();
    expect((await cli(["config", "check", "ledger"])).err).not.toContain("eval proof");
  });

  it("refuses a plugin the project does not list, a missing marketplace clone, and a bad commit", async () => {
    setUpMarket(home, ["rulebook@chiyanram", "team@acme"]);
    expect((await cli(["plugin", "update", "ledger", "other@chiyanram"])).err).toContain(
      'does not list "other@chiyanram"',
    );
    expect((await cli(["plugin", "update", "ledger", "team@acme"])).err).toContain("no marketplace clone at");
    expect((await update("nothead")).err).toContain("is not a commit");
    expect((await update("a", "b")).code).toBe(64);
    expect((await cli(["plugin", "update", "../x", "rulebook@chiyanram"])).err).toContain("not a plain project name");
  });
});
