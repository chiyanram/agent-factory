import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../src/app.js";
import type { FolderCall } from "../src/core/agent/folder.js";
import { LOGIN_ARGS } from "../src/core/agent/login.js";
import { specHash } from "../src/core/spec.js";
import { start } from "../src/core/start.js";
import { tempDir } from "./temp.js";
import { prop } from "../src/core/field.js";
import { laneSections } from "./spec-facts.js";

const SPEC = `# PROJ-1: a title\n\n## Intent\n\nDo the thing.\n\n## Acceptance criteria\n\n1. It works.\n\n## Design\n\nnone\n\n${laneSections("tiny")}`;

let home = "";
const started: {
  readonly bin: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}[] = [];
const backgrounded: { readonly args: readonly string[]; readonly log: string }[] = [];
const ACCEPTED =
  '{"type":"result","subtype":"success","is_error":false,"terminal_reason":"completed","result":"ok","total_cost_usd":0.008}';
const REFUSED =
  '{"type":"result","subtype":"success","is_error":true,"api_error_status":401,"terminal_reason":"api_error","result":"Failed to authenticate. API Error: 401 OAuth access token is invalid.","total_cost_usd":0}';
let loginAnswer = { code: 0, stdout: ACCEPTED };
const agentCalls: FolderCall[] = [];
const ME = { uid: process.getuid?.() ?? -1, gid: process.getgid?.() ?? -1 };
type Run = { readonly code: number; readonly out: string; readonly err: string };
type Asked = { readonly bin: string; readonly args: readonly string[] };
type Said = { readonly code: number; readonly stdout: string; readonly stderr: string };
const NO_CLI: Said = { code: 1, stdout: "", stderr: "no CLI in this test" };
let hostSays: (call: Asked) => Said | undefined = () => undefined;
const SOUND_VM = (call: Asked): Said | undefined => {
  if (call.bin === "systemctl" && call.args.join(" ") === "--user show-environment") {
    return { code: 0, stdout: "", stderr: "" };
  }
  return call.bin === "docker" && call.args[0] === "info"
    ? { code: 0, stdout: "runc\nsysbox-runc\n", stderr: "" }
    : undefined;
};
async function cli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = { FACTORY_HOME: home },
  pasted = "",
): Promise<Run> {
  let out = "";
  let err = "";
  const code = await runCli(argv, {
    env,
    out: (t) => (out += t),
    err: (t) => (err += t),
    readSecret: async () => pasted,
    readStdin: async () => pasted,
    system: {
      platform: "linux",
      ...ME,
      run: async (call) => hostSays(call) ?? NO_CLI,
      interactive: async (call) => (started.push(call), 0),
      background: async (call) => (backgrounded.push(call), { kind: "ok", value: 4242 }),
      agent: async (call) => (agentCalls.push(call), { ...loginAnswer, stderr: "" }),
    },
  });
  return { code, out, err };
}
function writeSpec(text: string): void {
  mkdirSync(join(home, "specs", "ledger", "PROJ-1"), { recursive: true });
  writeFileSync(join(home, "specs", "ledger", "PROJ-1", "spec.md"), text);
}

beforeEach(() => {
  home = tempDir("factory-cli-");
  backgrounded.length = 0;
  agentCalls.length = 0;
  loginAnswer = { code: 0, stdout: ACCEPTED };
  hostSays = () => undefined;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("agent-factory spec", () => {
  it("prints the hash of a spec that follows the template, exit 0", async () => {
    writeSpec(SPEC);
    const run = await cli(["spec", "ledger", "PROJ-1"]);
    expect(run).toMatchObject({
      code: 0,
      out: `spec ledger/PROJ-1 ${specHash(SPEC)} ${join(home, "specs", "ledger", "PROJ-1", "spec.md")}\n`,
    });
  });

  it("names the command that starts the design review of a STARTed ticket when no loop runs", async () => {
    const where = { home, project: "ledger", ticket: "PROJ-1" };
    await start({ where, by: "ram", via: "terminal", at: "2026-11-07T07:00:00Z", branch: "absent", confirmed: false });
    const bug = SPEC.replace(`none\n\n${laneSections("tiny")}`, `One check in the service.\n\n${laneSections("bug")}`);
    writeSpec(bug);
    const run = await cli(["spec", "ledger", "PROJ-1"]);
    expect(run.code).toBe(0);
    expect(run.out.split("\n")).toEqual([
      `spec ledger/PROJ-1 ${specHash(bug)} ${join(home, "specs", "ledger", "PROJ-1", "spec.md")}`,
      "next: agent-factory dispatch ledger starts the design review; no orchestrator loop runs for ledger",
      "",
    ]);
  });

  it("lists what a spec is missing, exit 2", async () => {
    writeSpec(SPEC.replace("1. It works.", "TBD"));
    const run = await cli(["spec", "ledger", "PROJ-1"]);
    expect(run.code).toBe(2);
    expect(run.err).toContain("Acceptance criteria");
  });

  it("stops a spec whose planned files need a heavier lane, and one with a cite that does not hold, exit 2", async () => {
    mkdirSync(join(home, "projects"), { recursive: true });
    writeFileSync(
      join(home, "projects", "ledger.json"),
      JSON.stringify({ lanes: { oneWayDoor: ["db/migration/**"] } }),
    );
    writeSpec(SPEC.replace(laneSections("tiny"), laneSections("bug", ["db/migration/V2__add.sql"])));
    const raised = await cli(["spec", "ledger", "PROJ-1"]);
    expect(raised.code).toBe(2);
    expect(raised.err).toContain("the lane is raised from bug to one-way door");
    const clone = join(home, "clone");
    mkdirSync(clone);
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["init", "-q"], { cwd: clone });
    writeSpec(SPEC.replace("Do the thing.", "Do the thing; see src/a.ts:3@0000000."));
    const cited = await cli(["spec", "ledger", "PROJ-1"], {
      FACTORY_HOME: home,
      FACTORY_REPO: clone,
      PATH: process.env.PATH,
    });
    expect(cited.code).toBe(2);
    expect(cited.err).toContain("src/a.ts:3@0000000: 0000000 is not a commit in the project's clone");
  });

  it("says the cites were not checked when no clone is set, and stops nothing for them (#489)", async () => {
    writeSpec(SPEC.replace("Do the thing.", "Do the thing; see src/a.ts:3@0000000 and Makefile:1@0000000."));
    const run = await cli(["spec", "ledger", "PROJ-1"]);
    expect(run.code).toBe(0);
    expect(run.err).toBe(
      "agent-factory spec: 2 cite(s) not checked: no clone set (FACTORY_REPO); the design review checks them\n",
    );
    const relative = await cli(["spec", "ledger", "PROJ-1"], {
      FACTORY_HOME: home,
      FACTORY_REPO: "clone",
      PATH: process.env.PATH,
    });
    expect(relative.err).toBe(
      'agent-factory spec: 2 cite(s) not checked: FACTORY_REPO must be an absolute path, got "clone"; the design review checks them\n',
    );
    writeSpec(SPEC);
    expect((await cli(["spec", "ledger", "PROJ-1"])).err).toBe("");
  });

  it("stops a spec whose Blocked by line is not one ticket, exit 2, naming the line (#494)", async () => {
    writeSpec(`${SPEC}\n## Blocked by\n\n- PROJ-2, PROJ-3\n`);
    const run = await cli(["spec", "ledger", "PROJ-1"]);
    expect(run.code).toBe(2);
    expect(run.err).toContain(`the '## Blocked by' line "PROJ-2, PROJ-3" is not one ticket`);
    writeSpec(`${SPEC}\n## Blocked by\n\n- PROJ-2\n- #3\n`);
    expect((await cli(["spec", "ledger", "PROJ-1"])).code).toBe(0);
  });

  it("--show prints the spec's text as stored, exit 0, even when it fails the checks; none is exit 1", async () => {
    const failing = SPEC.replace("1. It works.", "TBD");
    writeSpec(failing);
    expect(await cli(["spec", "ledger", "PROJ-1", "--show"])).toMatchObject({ code: 0, out: failing, err: "" });
    writeSpec(SPEC);
    expect(await cli(["spec", "ledger", "PROJ-1", "--show"])).toMatchObject({ code: 0, out: SPEC });
    expect((await cli(["spec", "ledger", "PROJ-2", "--show"])).code).toBe(1);
    expect((await cli(["spec", "--template", "--show", "PROJ-1"])).code).toBe(64);
    writeSpec(`${SPEC}\u001b[2J a\rb\r\n`);
    expect((await cli(["spec", "ledger", "PROJ-1", "--show"])).out).toBe(`${SPEC}\\u001b[2J a\\u000db\r\n`);
  });

  it("says how to start when there is no spec, exit 1", async () => {
    const run = await cli(["spec", "ledger", "PROJ-1"]);
    expect(run.code).toBe(1);
    expect(run.err).toContain("agent-factory spec --template PROJ-1");
  });

  it("prints a template, and the usage line when arguments are missing (exit 64)", async () => {
    expect((await cli(["spec", "--template", "PROJ-9"])).out).toContain("# PROJ-9:");
    expect((await cli(["spec", "ledger"])).code).toBe(64);
  });

  it("refuses an empty or relative FACTORY_HOME, never reading the current folder", async () => {
    for (const value of ["", "relative/home"]) {
      const run = await cli(["spec", "ledger", "PROJ-1"], { FACTORY_HOME: value });
      expect(run.code).toBe(1);
      expect(run.err).toContain("FACTORY_HOME must be an absolute path");
    }
  });
});

describe("agent-factory review-again", () => {
  it("records the person's word at the current hash (0), refuses another hash (1), prints its usage (64)", async () => {
    writeSpec(SPEC);
    const hash = specHash(SPEC);
    const said = await cli(["review-again", "ledger", "PROJ-1", hash]);
    expect(said).toMatchObject({
      code: 0,
      out: expect.stringMatching(new RegExp(`^review once more: ledger/PROJ-1, the hash ${hash}, by `)),
    });
    const record = JSON.parse(readFileSync(join(home, "review-again", "ledger", "PROJ-1.json"), "utf8")) as unknown;
    expect(record).toMatchObject({ spec_hash: hash, via: "terminal" });
    expect((await cli(["review-again", "ledger", "PROJ-1", specHash("other")])).code).toBe(1);
    expect((await cli(["review-again", "ledger", "PROJ-1"])).code).toBe(64);
  });
});

describe("agent-factory approve and approval", () => {
  it("approve records, approval says approved (0), an edit makes it stale (3)", async () => {
    writeSpec(SPEC);
    const hash = specHash(SPEC);
    expect((await cli(["approval", "ledger", "PROJ-1"])).code).toBe(4);
    const approved = await cli(["approve", "ledger", "PROJ-1", hash]);
    expect(approved.code).toBe(0);
    expect(approved.out).toMatch(new RegExp(`^approved ledger/PROJ-1, the hash ${hash}, by `));
    expect((await cli(["approval", "ledger", "PROJ-1"])).code).toBe(0);
    writeSpec(SPEC.replace("It works.", "It works, fast."));
    const stale = await cli(["approval", "ledger", "PROJ-1"]);
    expect(stale.code).toBe(3);
    expect(stale.out).toContain("approve again");
  });

  it("spec and approve name a design.md left beside the spec; approve takes one hash, never a second", async () => {
    writeSpec(SPEC);
    writeFileSync(join(home, "specs", "ledger", "PROJ-1", "design.md"), "# Design\n\nOne table.\n");
    expect(await cli(["spec", "ledger", "PROJ-1"])).toMatchObject({
      code: 2,
      err: expect.stringContaining("move its text into the spec's '## Design' section"),
    });
    expect((await cli(["approve", "ledger", "PROJ-1", specHash(SPEC)])).err).toContain("delete the file");
    rmSync(join(home, "specs", "ledger", "PROJ-1", "design.md"));
    const two = await cli(["approve", "ledger", "PROJ-1", specHash(SPEC), "none"]);
    expect(two).toMatchObject({ code: 64, err: expect.stringContaining("give the one hash") });
  });

  it("approval says stale (3) for a record that bound a design file, and names the move", async () => {
    writeSpec(SPEC);
    mkdirSync(join(home, "approvals", "ledger"), { recursive: true });
    const old = { version: 2, kind: "approval", project: "ledger", ticket: "PROJ-1", spec_hash: specHash(SPEC) };
    const record = { ...old, design_hash: "d".repeat(64), by: "ram", via: "terminal", at: "t" };
    writeFileSync(join(home, "approvals", "ledger", "PROJ-1.json"), JSON.stringify(record));
    const stale = await cli(["approval", "ledger", "PROJ-1"]);
    expect(stale).toMatchObject({
      code: 3,
      out: expect.stringContaining("the design moved into the spec's ## Design"),
    });
  });

  it("approve refuses a short hash or a changed spec (1), and prints its usage when arguments are missing (64)", async () => {
    writeSpec(SPEC);
    expect((await cli(["approve", "ledger", "PROJ-1", specHash(SPEC).slice(0, 12)])).code).toBe(1);
    expect((await cli(["approve", "ledger", "PROJ-1", specHash("other")])).code).toBe(1);
    expect((await cli(["approve", "ledger", "PROJ-1"])).code).toBe(64);
    expect((await cli(["approval", "ledger"])).code).toBe(64);
  });

  it("approval refuses a broken record (1), and both refuse a relative FACTORY_HOME", async () => {
    writeSpec(SPEC);
    mkdirSync(join(home, "approvals", "ledger"), { recursive: true });
    writeFileSync(join(home, "approvals", "ledger", "PROJ-1.json"), "{not json");
    expect((await cli(["approval", "ledger", "PROJ-1"])).code).toBe(1);
    for (const argv of [
      ["approve", "ledger", "PROJ-1", specHash(SPEC)],
      ["approval", "ledger", "PROJ-1"],
    ]) {
      const run = await cli(argv, { FACTORY_HOME: "" });
      expect(run.code).toBe(1);
      expect(run.err).toContain("FACTORY_HOME must be an absolute path");
    }
  });
});

function fakeGlab(): string {
  const answers = {
    user: { username: "ram" },
    members: {
      data: {
        project: {
          projectMembers: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ user: { username: "ram" }, accessLevel: { integerValue: 50 } }],
          },
        },
      },
    },
    branches: {
      data: {
        project: {
          mergeRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              { iid: "11", sourceBranch: "feature/login" },
              { iid: "12", sourceBranch: "factory/PROJ-12" },
            ],
          },
        },
      },
    },
    open: {
      data: {
        project: {
          mergeRequest: {
            iid: "12",
            draft: false,
            diffHeadSha: "1a2b3c4d5e6f",
            sourceBranch: "factory/PROJ-12",
            sourceProjectId: 1,
            targetProjectId: 1,
            conflicts: false,
            mergeStatusEnum: "CAN_BE_MERGED",
            labels: { pageInfo: { hasNextPage: false }, nodes: [{ title: "agent::claimed" }] },
            headPipeline: { status: "SUCCESS", sha: "1a2b3c4d5e6f" },
            notes: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [
                {
                  body: "[writer] OPEN: which port?",
                  createdAt: "2026-11-02T10:00:00Z",
                  author: { username: "ram" },
                },
              ],
            },
          },
        },
      },
    },
    merged: [{ iid: 9, source_branch: "factory/PROJ-9", source_project_id: 1, target_project_id: 1 }],
  };
  const reply = (body: unknown) => `printf 'HTTP/2.0 200 OK\\r\\n\\r\\n%s' '${JSON.stringify(body)}'`;
  const script = `#!/bin/sh
case "$*" in
  *projectMembers*) ${reply(answers.members)} ;;
  *mergeRequests*) ${reply(answers.branches)} ;;
  *"mergeRequest(iid"*) ${reply(answers.open)} ;;
  *merge_requests\\?state=merged*) ${reply(answers.merged)} ;;
  *" user "*|*" user") ${reply(answers.user)} ;;
  *) echo "fake glab: unexpected $*" >&2; exit 3 ;;
esac
`;
  const path = join(home, "glab");
  writeFileSync(path, script, { mode: 0o755 });
  return path;
}

describe("agent-factory poll", () => {
  it("prints one line per change, read through the forge's CLI", async () => {
    const env = { FACTORY_PROJECT: "aruvii/agent-platform", FACTORY_GLAB: fakeGlab(), PATH: process.env.PATH };
    const run = await cli(["poll"], env);
    expect(run).toEqual({
      code: 0,
      out: "!9 merged claimed=yes\n!12 head=1a2b3c4d draft=no claimed=yes pipeline=success needs_human=no stop=no asks=1 conflict=no\n",
      err: "",
    });
    const json = await cli(["poll", "--json"], env);
    expect(JSON.parse(json.out.split("\n")[1]!)).toMatchObject({
      kind: "open",
      number: 12,
      asks: 1,
      pipeline: { kind: "success" },
    });
  });

  it("fails with the reason, and prints no line, when a setting or the forge fails", async () => {
    const bad = await cli(["poll"], { FACTORY_FORGE: "github", FACTORY_PROJECT: "ledger" });
    expect(bad).toMatchObject({ code: 1, out: "" });
    expect(bad.err).toContain("must be owner/name");
    const down = await cli(["poll"], { FACTORY_PROJECT: "a/b", FACTORY_GLAB: join(home, "missing-glab") });
    expect(down).toMatchObject({ code: 1, out: "" });
    expect(down.err).toContain("no HTTP status");
  });
});

function writeProject(name: string, gitHostProject: string, clone = home): void {
  mkdirSync(join(home, "projects"), { recursive: true });
  writeFileSync(join(home, "projects", `${name}.json`), JSON.stringify({ gitHost: "gitlab", gitHostProject, clone }));
}

describe("commands read the project's git host and clone from the project file (#382)", () => {
  const POLLED = "!9 merged claimed=yes\n";
  const bare = () => ({ FACTORY_HOME: home, FACTORY_GLAB: fakeGlab(), PATH: process.env.PATH });

  it("poll with no export reads the one project in the factory home, or the project it names", async () => {
    writeProject("ledger", "aruvii/agent-platform");
    const sole = await cli(["poll"], bare());
    expect(sole).toMatchObject({ code: 0, out: expect.stringContaining(POLLED) });
    const named = await cli(["poll", "ledger"], bare());
    expect(named).toMatchObject({ code: 0, out: expect.stringContaining(POLLED) });
  });

  it("refuses when the factory home holds no project or several and none is named, and names them", async () => {
    expect(await cli(["poll"], bare())).toMatchObject({
      code: 1,
      out: "",
      err: expect.stringContaining("no project in"),
    });
    writeProject("ledger", "aruvii/agent-platform");
    writeProject("shop", "aruvii/shop");
    const many = await cli(["status", "12", "aaaa1111", "line"], bare());
    expect(many).toMatchObject({ code: 1, out: "" });
    expect(many.err).toContain("holds 2 projects (ledger, shop); name one: agent-factory status <project> <number>");
    const unknown = await cli(["poll", "nope"], bare());
    expect(unknown).toMatchObject({ code: 1 });
    expect(unknown.err).toContain("or name one of ledger, shop");
    expect((await cli(["poll", "shop"], bare())).code).toBe(0);
  });

  it("the coordinator's project is the default; an exported FACTORY_PROJECT keeps the old form", async () => {
    writeProject("ledger", "aruvii/agent-platform");
    writeProject("shop", "not a project");
    const coordinated = await cli(["poll"], { ...bare(), FACTORY_DEFAULT_PROJECT: "ledger" });
    expect(coordinated).toMatchObject({ code: 0, out: expect.stringContaining(POLLED) });
    const old = await cli(["poll"], { ...bare(), FACTORY_PROJECT: "aruvii/agent-platform" });
    expect(old).toMatchObject({ code: 0, out: expect.stringContaining(POLLED) });
  });

  it("a command reads the clone from the project file", async () => {
    writeProject("ledger", "aruvii/agent-platform", "clone");
    const run = await cli(["poll", "ledger"], bare());
    expect(run).toMatchObject({
      code: 1,
      err: expect.stringContaining(`clone in ${join(home, "projects", "ledger.json")}:1 must be an absolute file path`),
    });
  });

  it("coordinator <project> starts the session with that project as its default; the only one with none named", async () => {
    expect((await cli(["setup", "coordinator"])).code).toBe(0);
    writeProject("ledger", "aruvii/agent-platform");
    started.length = 0;
    expect(await cli(["coordinator"])).toMatchObject({ code: 0, err: expect.stringContaining("for ledger") });
    expect(await cli(["coordinator", "ledger", "copilot"])).toMatchObject({ code: 0 });
    expect(started.map((s) => [s.bin, s.env.FACTORY_DEFAULT_PROJECT])).toEqual([
      ["claude", "ledger"],
      ["copilot", "ledger"],
    ]);
    writeProject("shop", "aruvii/shop");
    started.length = 0;
    expect(await cli(["coordinator"])).toMatchObject({ code: 0 });
    expect(started.map((s) => s.env.FACTORY_DEFAULT_PROJECT)).toEqual([undefined]);
  });

  it("coordinator --discord needs its project named and Claude Code, and refuses before Claude without its files (#732)", async () => {
    expect((await cli(["setup", "coordinator"])).code).toBe(0);
    writeProject("ledger", "aruvii/agent-platform");
    started.length = 0;
    const env = { FACTORY_HOME: home, HOME: home };
    expect(await cli(["coordinator", "--discord"], env)).toMatchObject({ code: 64 });
    expect(await cli(["coordinator", "ledger", "copilot", "--discord"], env)).toMatchObject({ code: 64 });
    expect(await cli(["coordinator", "ledger", "--discord"], env)).toMatchObject({
      code: 1,
      err: expect.stringContaining(join(home, ".claude", "channels", "discord-ledger")),
    });
    expect(started).toEqual([]);
  });

  it("setup claude --seat coordinator stores the seat's token in its own user's folder, apart from the runs' (#550)", async () => {
    const TOKEN = "sk-ant-oat01-AbCdEf0123456789_xyz-SEAT";
    const env = { FACTORY_HOME: home, HOME: home, XDG_CONFIG_HOME: join(home, "elsewhere") };
    expect(await cli(["setup", "copilot", "--seat", "coordinator"], env)).toMatchObject({ code: 64 });
    expect(await cli(["setup", "claude", "--seat", "reviewer"], env)).toMatchObject({ code: 64 });
    const run = await cli(["setup", "claude", "--seat", "coordinator"], env, TOKEN);
    expect(run).toMatchObject({
      code: 0,
      out: expect.stringContaining(
        `stored the coordinator's own claude token in ${join(home, ".config", "agent-factory")}`,
      ),
    });
    expect(existsSync(join(home, ".config", "agent-factory", "secrets", "claude-coordinator-token"))).toBe(true);
    expect(existsSync(join(home, "secrets", "claude-token"))).toBe(false);
    expect(run.out).not.toContain(TOKEN);
    const status = (await cli(["setup", "status"], { ...env, FACTORY_BOX: "vm" })).out;
    expect(status).toMatch(/^coordinator seat claude token: valid, \d+ days left/m);
    expect(status).toMatch(/^claude token: none/m);
    const other = await cli(["setup", "status"], { ...env, HOME: join(home, "none"), FACTORY_BOX: "vm" });
    expect(other.out).toContain("coordinator seat token: none for this OS user, so the chat shares the runs' limit");
    expect((await cli(["setup", "coordinator"], env)).code).toBe(0);
    started.length = 0;
    expect(await cli(["coordinator"], env)).toMatchObject({ code: 0 });
    expect(started[0]?.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    expect(started[0]?.args.join(" ")).not.toContain(TOKEN);
  });

  it("coordinator-brief prints the role and the wall, and exits 0 when the handoff note cannot be read (#732)", async () => {
    const run = await cli(["coordinator-brief"], { FACTORY_HOME: home, FACTORY_DEFAULT_PROJECT: "nowhere" });
    expect(run).toMatchObject({ code: 0, out: expect.stringContaining("project coordinator for nowhere") });
    expect(run.out).toContain("agent-factory approve");
    expect(await cli(["coordinator-brief"], { FACTORY_HOME: home })).toMatchObject({
      code: 0,
      out: expect.stringContaining("You are the project coordinator:"),
    });
  });

  it("coordinator-turn logs the turn's size, and at the reset size shows the person a line to reset (#732)", async () => {
    const transcript = join(home, "t.jsonl");
    const turn = (tokens: number): string => {
      const usage = { input_tokens: tokens, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
      writeFileSync(transcript, `${JSON.stringify({ type: "assistant", message: { usage } })}\n`);
      return JSON.stringify({ session_id: "s1", transcript_path: transcript });
    };
    const env = { FACTORY_HOME: home, HOME: home, FACTORY_DEFAULT_PROJECT: "ledger" };
    expect(await cli(["coordinator-turn"], env, turn(1000))).toEqual({ code: 0, out: "", err: "" });
    const big = await cli(["coordinator-turn"], env, turn(130_000));
    expect(big.code).toBe(0);
    expect(JSON.parse(big.out)).toEqual({ systemMessage: expect.stringContaining("agent-factory handoff ledger") });
    const log = readFileSync(join(home, ".local", "state", "agent-factory", "coordinator-ledger.jsonl"), "utf8");
    expect(
      log
        .trim()
        .split("\n")
        .map((l): unknown => JSON.parse(l))
        .map((l) => prop(l, "kind")),
    ).toEqual(["turn", "turn", "reset"]);
    expect(await cli(["coordinator-turn"], env, "not json")).toMatchObject({ code: 0 });
  });

  it("coordinator-brief logs a start from a compaction as a fault and says so first (#732)", async () => {
    const env = { FACTORY_HOME: home, HOME: home };
    const run = await cli(["coordinator-brief"], env, JSON.stringify({ source: "compact", session_id: "s1" }));
    expect(run.out.split("\n")[0]).toContain("compacted, which is a fault");
    expect(readFileSync(join(home, ".local", "state", "agent-factory", "coordinator-none.jsonl"), "utf8")).toContain(
      '"kind":"compaction"',
    );
  });
});

describe("the old loop commands are gone: the orchestrator claims, releases and reconciles (#766)", () => {
  it("claim, release, block and reconcile are unknown commands: the help, exit 64", async () => {
    const help = (await cli(["--help"])).out;
    for (const argv of [["claim", "12"], ["release", "ledger", "12"], ["block", "12", "why"], ["reconcile"]]) {
      const run = await cli(argv);
      expect({ argv, code: run.code, help: run.out === help }).toEqual({ argv, code: 64, help: true });
    }
    expect(help).not.toMatch(/^ {2}(claim|release|block|reconcile)\b/m);
  });

  it("no reference page or how-to names them as a command", () => {
    for (const page of ["docs/reference/cli.md", "docs/reference/settings.md", "docs/how-to/set-up-coordinator.md"]) {
      const text = readFileSync(page, "utf8");
      expect({
        page,
        named: /agent-factory (claim|release|block|reconcile)\b|`(claim|release|block|reconcile)`/.test(text),
      }).toEqual({
        page,
        named: false,
      });
    }
  });
});

describe("agent-factory app-token", () => {
  it("prints its usage without exactly one project (64), and fails when this user holds no App (1)", async () => {
    expect((await cli(["app-token"])).code).toBe(64);
    expect((await cli(["app-token", "a/b", "c/d"])).code).toBe(64);
    const run = await cli(["app-token", "chiyanram/ledger"]);
    expect(run.code).toBe(1);
    expect(run.out).toBe("");
    expect(run.err).toContain("github-app.json");
  });
});

function branchGlab(there: boolean): string {
  const body = JSON.stringify(there ? [{ name: "factory/PROJ-1" }] : []);
  const path = join(home, "glab");
  writeFileSync(
    path,
    `#!/bin/sh\ncase "$*" in\n  *repository/branches*) printf 'HTTP/2.0 200 OK\\r\\n\\r\\n%s' '${body}' ;;\n  *) exit 3 ;;\nesac\n`,
    { mode: 0o755 },
  );
  return path;
}

function issueGlab(): string {
  const path = join(home, "glab");
  writeFileSync(
    path,
    `#!/bin/sh\ncase "$*" in\n  *issues/2*) printf 'HTTP/2.0 200 OK\\r\\n\\r\\n'; cat '${join(home, "issue.json")}' ;;\n  *) exit 3 ;;\nesac\n`,
    { mode: 0o755 },
  );
  return path;
}

describe("the issue spec store (#381)", () => {
  const ISSUE = SPEC.replace("# PROJ-1: a title", "# 2: a title");
  const issue = (description: string | null): void =>
    writeFileSync(join(home, "issue.json"), JSON.stringify({ iid: 2, description }));
  const project = (extra: object = {}): void => {
    mkdirSync(join(home, "projects"), { recursive: true });
    writeFileSync(
      join(home, "projects", "ledger.json"),
      JSON.stringify({ gitHost: "gitlab", gitHostProject: "a/ledger", clone: home, specStore: "issue", ...extra }),
    );
  };
  const env = () => ({ FACTORY_HOME: home, FACTORY_GLAB: issueGlab() });

  it("spec reads and hashes the issue's body; approve binds it; an edit to the issue makes the approval stale", async () => {
    project();
    issue(ISSUE.replaceAll("\n", "\r\n"));
    const hash = specHash(ISSUE);
    const read = await cli(["spec", "ledger", "2"], env());
    expect(read).toMatchObject({ code: 0, out: `spec ledger/2 ${hash} issue #2 of a/ledger\n` });
    expect((await cli(["approve", "ledger", "2", hash, "--no-loop"], env())).code).toBe(0);
    expect((await cli(["approval", "ledger", "2"], env())).code).toBe(0);
    issue(ISSUE.replace("It works.", "It works, fast."));
    const stale = await cli(["approval", "ledger", "2"], env());
    expect(stale).toMatchObject({ code: 3, out: expect.stringContaining("approve again") });
    expect((await cli(["approve", "ledger", "2", hash, "--no-loop"], env())).err).toContain("it changed");
  });

  it("checks the issue's body by the template; an empty body is no spec; a ticket must be the issue number", async () => {
    project();
    issue(ISSUE.replace("1. It works.", "TBD"));
    expect(await cli(["spec", "ledger", "2"], env())).toMatchObject({
      code: 2,
      err: expect.stringContaining("Acceptance criteria"),
    });
    issue(null);
    expect(await cli(["spec", "ledger", "2"], env())).toMatchObject({
      code: 1,
      err: expect.stringContaining("no spec at issue #2 of a/ledger; write the spec in the issue's body"),
    });
    expect(await cli(["spec", "ledger", "PROJ-1"], env())).toMatchObject({
      code: 1,
      err: expect.stringContaining("the ticket is the issue number"),
    });
  });

  it("--show prints the issue's body as it is, exit 0, even when it fails the checks (#542)", async () => {
    project();
    const failing = ISSUE.replace("1. It works.", "TBD").replaceAll("\n", "\r\n");
    issue(failing);
    expect(await cli(["spec", "ledger", "2", "--show"], env())).toMatchObject({ code: 0, out: failing, err: "" });
    issue(null);
    expect(await cli(["spec", "ledger", "2", "--show"], env())).toMatchObject({
      code: 1,
      err: expect.stringContaining("no spec at issue #2 of a/ledger"),
    });
  });

  it("a work project refuses the issue store; a local spec is never read from the issue", async () => {
    project({ work: true });
    issue(ISSUE);
    expect(await cli(["spec", "ledger", "2"], env())).toMatchObject({
      code: 1,
      err: expect.stringContaining("where the spec stays local"),
    });
    project({ specStore: "local" });
    expect((await cli(["spec", "ledger", "2"], env())).err).toContain(join(home, "specs", "ledger", "2", "spec.md"));
  });
});

describe("agent-factory start (#227)", () => {
  const env = (there: boolean) => ({
    FACTORY_HOME: home,
    FACTORY_PROJECT: "a/ledger",
    FACTORY_GLAB: branchGlab(there),
  });

  it("records a human's START; with factory/<ticket> on the git host it asks first (3) and --yes starts", async () => {
    const run = await cli(["start", "ledger", "PROJ-1"], env(false));
    expect(run).toMatchObject({ code: 0, out: expect.stringMatching(/^started ledger\/PROJ-1 by /) });
    expect(JSON.parse(readFileSync(join(home, "starts", "ledger", "PROJ-1.json"), "utf8"))).toMatchObject({
      kind: "start",
      ticket: "PROJ-1",
      via: "terminal",
    });
    rmSync(join(home, "starts"), { recursive: true });
    const asked = await cli(["start", "ledger", "PROJ-1"], env(true));
    expect(asked).toMatchObject({ code: 3, err: expect.stringContaining("already on the git host") });
    expect((await cli(["start", "ledger", "PROJ-1", "--yes"], env(true))).code).toBe(0);
  });

  it("prints its usage without exactly a project and a plain ticket (64); a git host it cannot read refuses (1)", async () => {
    expect((await cli(["start", "ledger"])).code).toBe(64);
    expect((await cli(["start", "ledger", "../x"])).code).toBe(64);
    const down = await cli(["start", "ledger", "PROJ-1"], {
      FACTORY_HOME: home,
      FACTORY_PROJECT: "a/b",
      FACTORY_GLAB: join(home, "none"),
    });
    expect(down.code).toBe(1);
  });
});

describe("start and approve start the orchestrator loop (#305)", () => {
  const env = () => ({ FACTORY_HOME: home, FACTORY_PROJECT: "a/ledger", FACTORY_GLAB: branchGlab(false) });
  const LOG = () => join(home, "runs", "ledger", "loop.log");

  it("start starts a loop in the background when none runs; approve too; never one that runs", async () => {
    const first = await cli(["start", "ledger", "PROJ-1"], env());
    expect(first.code).toBe(0);
    expect(first.out).toContain("started the orchestrator loop for ledger (pid 4242)");
    expect(backgrounded).toEqual([{ args: ["dispatch", "ledger"], log: LOG() }]);
    mkdirSync(join(home, "runs", "ledger"), { recursive: true });
    writeFileSync(join(home, "runs", "ledger", "loop.pid"), `${process.pid}:x`);
    writeSpec(SPEC);
    const approved = await cli(["approve", "ledger", "PROJ-1", specHash(SPEC)]);
    expect(approved).toMatchObject({
      code: 0,
      out: expect.stringContaining(`the orchestrator loop for ledger is already running (pid ${process.pid})`),
    });
    expect(backgrounded.length).toBe(1);
    expect(existsSync(join(home, "runs", "ledger", "loop.wake"))).toBe(true);
    writeFileSync(join(home, "runs", "ledger", "loop.pid"), "999999999:x");
    expect((await cli(["approve", "ledger", "PROJ-1", specHash(SPEC)])).out).toContain("started the orchestrator loop");
    expect(backgrounded.length).toBe(2);
  });

  it("--no-loop starts none, and a refused START or approval starts none", async () => {
    expect((await cli(["start", "ledger", "PROJ-1", "--no-loop"], env())).code).toBe(0);
    writeSpec(SPEC);
    expect((await cli(["approve", "ledger", "PROJ-1", specHash(SPEC), "--no-loop"])).code).toBe(0);
    expect((await cli(["approve", "ledger", "PROJ-1", specHash("other")])).code).toBe(1);
    expect(backgrounded).toEqual([]);
  });
});

describe("agent-factory waive (#231)", () => {
  it("records a human's waiver of the test checks at the full head; a short head or no project refuses", async () => {
    const head = "c".repeat(40);
    const run = await cli(["waive", "ledger", "PROJ-1", head], { FACTORY_HOME: home });
    expect(run).toMatchObject({
      code: 0,
      out: expect.stringContaining(`waived the test checks of ledger/PROJ-1 at ${head}`),
    });
    expect(JSON.parse(readFileSync(join(home, "waivers", "ledger", "PROJ-1.json"), "utf8"))).toMatchObject({
      kind: "test-change",
      ticket: "PROJ-1",
      head,
      via: "terminal",
    });
    expect(await cli(["waive", "ledger", "PROJ-1", "cccc"], { FACTORY_HOME: home })).toMatchObject({
      code: 1,
      err: expect.stringContaining("full commit id"),
    });
    expect((await cli(["waive", "ledger", "PROJ-1"])).code).toBe(64);
    expect((await cli(["waive", "../x", "PROJ-1", head])).code).toBe(64);
  });
});

describe("agent-factory dispatch", () => {
  it("refuses to start while the coordinator's settings are missing or looser than its wall (#105)", async () => {
    const run = await cli(["dispatch", "ledger", "--once"], { FACTORY_HOME: home, FACTORY_PROJECT: "a/b" });
    expect(run).toMatchObject({ code: 1, err: expect.stringContaining("no coordinator settings") });
  });

  it("takes exactly one project (64 otherwise); without --once it is the loop, refused like a pass (#305)", async () => {
    const loop = await cli(["dispatch", "ledger"], { FACTORY_HOME: home, FACTORY_PROJECT: "a/b" });
    expect(loop).toMatchObject({ code: 1, err: expect.stringContaining("no coordinator settings") });
    expect((await cli(["dispatch"])).code).toBe(64);
    expect((await cli(["dispatch", "--once"])).code).toBe(64);
    expect((await cli(["dispatch", "ledger", "extra", "--once"])).code).toBe(64);
    const usage = expect.stringContaining("dispatch <project> --service");
    expect(await cli(["dispatch", "ledger", "--service", "--once"])).toMatchObject({ code: 64, err: usage });
    expect(await cli(["dispatch", "ledger", "--service", "--dry-run"])).toMatchObject({ code: 64, err: usage });
  });

  describe("refuses to start while the coordinator's OS user can write the approvals (ADR-0032 V2)", () => {
    const asUser = async (env: NodeJS.ProcessEnv, uid: number): Promise<Run> => {
      let out = "";
      let err = "";
      const ids: Readonly<Record<string, string>> = { "-u": `${uid}\n`, "-G": `${uid}\n` };
      const code = await runCli(["dispatch", "ledger", "--once"], {
        env: { FACTORY_HOME: home, FACTORY_PROJECT: "a/b", ...env },
        out: (t) => (out += t),
        err: (t) => (err += t),
        readSecret: async () => "",
        readStdin: async () => "",
        system: {
          platform: "linux",
          ...ME,
          run: async (call) =>
            call.bin === "id" && call.args[1] === "ram"
              ? { code: 0, stdout: ids[call.args[0] ?? ""] ?? "", stderr: "" }
              : { code: 1, stdout: "", stderr: "id: no such user" },
          interactive: async () => 0,
          background: async () => ({ kind: "ok", value: 1 }),
          agent: async () => ({ code: 1, stdout: "", stderr: "" }),
        },
      });
      return { code, out, err };
    };

    it("refuses when coordinator.user names the user that owns the factory home", async () => {
      const run = await asUser({ FACTORY_COORDINATOR_USER: "ram" }, ME.uid);
      expect(run.code).toBe(1);
      expect(run.err).toContain("the coordinator's OS user ram can write the approvals: ");
      expect(run.err).toMatch(ME.uid === 0 ? /ram can write every file on the host/ : `ram owns ${home}`);
    });

    it("refuses a coordinator.user the host does not know", async () => {
      const run = await asUser({ FACTORY_COORDINATOR_USER: "bob" }, ME.uid);
      expect(run).toMatchObject({ code: 1, err: expect.stringContaining("cannot read the OS user bob") });
    });

    it("goes on to its other checks when the approvals are out of the user's reach, or no user is named", async () => {
      const other = await asUser({ FACTORY_COORDINATOR_USER: "ram" }, ME.uid + 4242);
      expect(other.err).not.toContain("approvals");
      expect(other.err).toContain("no coordinator settings");
      expect((await asUser({}, ME.uid)).err).toContain("no coordinator settings");
    });
  });

  it("refuses a bad quiet time, and a project that is not a plain name", async () => {
    const bad = await cli(["dispatch", "ledger", "--once"], {
      FACTORY_HOME: home,
      FACTORY_QUIET_MINUTES: "soon",
      FACTORY_PROJECT: "a/b",
    });
    expect(bad).toMatchObject({ code: 1 });
    expect(bad.err).toContain("FACTORY_QUIET_MINUTES");
  });
});

describe("agent-factory setup", () => {
  const TOKEN = "sk-ant-oat01-AbCdEf0123456789_xyz-TOKEN";

  it("stores the pasted claude token and never prints it", async () => {
    const run = await cli(["setup", "claude"], { FACTORY_HOME: home }, `${TOKEN}\n`);
    expect(run.code).toBe(0);
    expect(run.out).toMatch(/^stored the claude token in .*secrets; made 20\d\d-.*, expires 20\d\d-/);
    expect(run.out + run.err).not.toContain(TOKEN);
  });

  describe("tries the pasted token with one real call before it stores it", () => {
    const stored = (): string => readFileSync(join(home, "secrets", "claude-token"), "utf8").trim();

    it("hands the token to the login call in its env, never in argv, and stores it once Anthropic accepts it", async () => {
      const run = await cli(["setup", "claude"], { FACTORY_HOME: home, GH_TOKEN: "ghp_host" }, TOKEN);
      expect(run.code).toBe(0);
      expect(agentCalls).toHaveLength(1);
      const [call] = agentCalls;
      expect(call?.args).toEqual(LOGIN_ARGS);
      expect(call?.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
      expect(call?.env.GH_TOKEN).toBeUndefined();
      expect(call?.args.join(" ")).not.toContain(TOKEN);
      expect(run.out).toContain("Anthropic accepted it");
      expect(stored()).toBe(TOKEN);
    });

    it("does not store a token Anthropic refuses, and keeps the one stored before", async () => {
      await cli(["setup", "claude"], { FACTORY_HOME: home }, TOKEN);
      loginAnswer = { code: 1, stdout: REFUSED };
      const other = "sk-ant-oat01-Revoked0123456789_xyz-TOKEN";
      const run = await cli(["setup", "claude"], { FACTORY_HOME: home }, other);
      expect(run.code).toBe(1);
      expect(run.err).toContain(
        "not stored: Anthropic refused this token (HTTP 401); make a new one with claude setup-token",
      );
      expect(run.out + run.err).not.toContain(other);
      expect(stored()).toBe(TOKEN);
    });

    it("stores a token it could not check, and says why: offline is not a refusal", async () => {
      loginAnswer = { code: 1, stdout: "" };
      const run = await cli(["setup", "claude"], { FACTORY_HOME: home }, TOKEN);
      expect(run.code).toBe(0);
      expect(run.out).toContain("stored the claude token");
      expect(run.out).toContain("could not check it with Anthropic: claude exited 1 with no result");
      expect(stored()).toBe(TOKEN);
    });

    it("makes no call for text that is not a token", async () => {
      const run = await cli(["setup", "claude"], { FACTORY_HOME: home }, "gho_16C7e42F292c6912E7710c838347Ae178B4a");
      expect(run.code).toBe(1);
      expect(agentCalls).toEqual([]);
    });
  });

  it("stores the Discord webhook at a hidden prompt, 0600, never printed; refuses anything else (#119)", async () => {
    const hook = "https://discord.com/api/webhooks/1234567890/abcdefghijklmnopqrstuvwxyz_-0123";
    const run = await cli(["setup", "discord"], { FACTORY_HOME: home }, `${hook}\n`);
    expect(run).toMatchObject({ code: 0, out: expect.stringContaining("stored the Discord webhook") });
    expect(run.out + run.err).not.toContain(hook);
    const file = join(home, "secrets", "discord-token");
    expect(readFileSync(file, "utf8").trim()).toBe(hook);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const bad = await cli(["setup", "discord"], { FACTORY_HOME: home }, "https://evil.example/hook");
    expect(bad).toMatchObject({ code: 1, err: expect.stringContaining("not a Discord webhook URL") });
    expect(bad.err).not.toContain("evil.example");
  });

  it("refuses a GitHub login and stores nothing", async () => {
    const run = await cli(["setup", "claude"], { FACTORY_HOME: home }, "gho_16C7e42F292c6912E7710c838347Ae178B4a");
    expect(run.code).toBe(1);
    expect(run.err).toContain("GitHub login");
    expect(run.err).not.toContain("gho_16C7");
    expect((await cli(["setup", "status"], { FACTORY_HOME: home, FACTORY_BOX: "vm" })).out).toContain(
      "claude token: none",
    );
  });

  it("status names the box, its risks and a valid token, exit 0", async () => {
    hostSays = SOUND_VM;
    await cli(["setup", "claude"], { FACTORY_HOME: home }, TOKEN);
    const run = await cli(["setup", "status"], { FACTORY_HOME: home, FACTORY_BOX: "vm" });
    expect(run.code).toBe(0);
    expect(run.out).toMatch(/^box: vm\n {2}risk: /);
    expect(run.out).toMatch(/claude token: valid, 36\d days left/);
    expect(run.out).not.toContain(TOKEN);
  });

  it("status lists a refused srt.readOnly folder under the srt runner, and fails (#371)", async () => {
    await cli(["setup", "claude"], { FACTORY_HOME: home }, TOKEN);
    const run = await cli(["setup", "status"], {
      FACTORY_HOME: home,
      FACTORY_BOX: "srt",
      FACTORY_SRT_READ_ONLY: JSON.stringify(["/usr"]),
    });
    expect(run.code).toBe(1);
    expect(run.out).toMatch(/^box: srt\n {2}risk: /);
    expect(run.out).toContain('  refused: srt.readOnly "/usr" is not under your home');
  });

  it("status fails a vm runner with no Sysbox, and names the host's checks (ADR-0032 V3)", async () => {
    await cli(["setup", "claude"], { FACTORY_HOME: home }, TOKEN);
    hostSays = (call) => (call.bin === "docker" ? { code: 0, stdout: "runc\n", stderr: "" } : SOUND_VM(call));
    const run = await cli(["setup", "status"], { FACTORY_HOME: home, FACTORY_BOX: "vm" });
    expect(run.code).toBe(1);
    expect(run.out).toContain(`node: ${process.versions.node}\n`);
    expect(run.out).toContain("user services: systemctl --user answers for this user\n");
    expect(run.out).toContain("vm runner: docker has no sysbox-runc runtime");
  });

  it("status fails when no box is chosen", async () => {
    await cli(["setup", "claude"], { FACTORY_HOME: home }, TOKEN);
    const run = await cli(["setup", "status"], { FACTORY_HOME: home });
    expect(run.code).toBe(1);
    expect(run.out).toContain("box: refused: FACTORY_BOX is not set");
  });

  it("names its steps when given none", async () => {
    expect((await cli(["setup"])).code).toBe(64);
  });

  describe("copilot (#690)", () => {
    const PAT = `github_pat_11ABCDEFG0${"a1B2_".repeat(16)}`;
    const soon = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

    it("stores a fine-grained token, 0600, with the expiry date typed, and never prints it", async () => {
      const run = await cli(["setup", "copilot", soon(90)], { FACTORY_HOME: home }, `${PAT}\n`);
      expect(run).toMatchObject({ code: 0, out: expect.stringContaining("stored the copilot token in") });
      expect(run.out).toContain(`expires ${soon(90)}T00:00:00.000Z`);
      expect(run.out + run.err).not.toContain(PAT);
      const file = join(home, "secrets", "copilot-token");
      expect(readFileSync(file, "utf8").trim()).toBe(PAT);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    });

    it("refuses a classic token, and the claude runner still refuses the fine-grained one", async () => {
      const classic = await cli(
        ["setup", "copilot", soon(90)],
        { FACTORY_HOME: home },
        "ghp_16C7e42F292c6912E7710c838347Ae178B4a",
      );
      expect(classic).toMatchObject({ code: 1, err: expect.stringContaining("fine-grained token") });
      expect(classic.err).not.toContain("ghp_16C7");
      const claude = await cli(["setup", "claude"], { FACTORY_HOME: home }, PAT);
      expect(claude).toMatchObject({ code: 1, err: expect.stringContaining("GitHub login") });
      expect(existsSync(join(home, "secrets", "copilot-token"))).toBe(false);
    });

    it("refuses a missing, past or too-late expiry and stores nothing", async () => {
      for (const date of [[], ["2020-01-01"], [soon(400)], ["tomorrow"]]) {
        const run = await cli(["setup", "copilot", ...date], { FACTORY_HOME: home }, PAT);
        expect(run.code).toBe(1);
        expect(run.err).toMatch(/expiry|YYYY-MM-DD/);
      }
      expect(existsSync(join(home, "secrets", "copilot-token"))).toBe(false);
    });

    it("refuses a missing expiry before it asks for the token", async () => {
      let asked = 0;
      const code = await runCli(["setup", "copilot"], {
        env: { FACTORY_HOME: home },
        out: () => undefined,
        err: () => undefined,
        readSecret: async () => (asked++, PAT),
        readStdin: async () => "",
        system: {
          platform: "linux",
          ...ME,
          run: async () => ({ code: 1, stdout: "", stderr: "" }),
          interactive: async () => 0,
          background: async () => ({ kind: "failed", reason: "none" }),
          agent: async () => ({ code: 127, stdout: "", stderr: "no agent CLI in this test" }),
        },
      });
      expect([code, asked]).toEqual([1, 0]);
    });

    it("status names a copilot token the store refuses, and fails", async () => {
      await cli(["setup", "claude"], { FACTORY_HOME: home }, TOKEN);
      await cli(["setup", "copilot", soon(90)], { FACTORY_HOME: home }, PAT);
      chmodSync(join(home, "secrets", "copilot-token"), 0o644);
      const run = await cli(["setup", "status"], { FACTORY_HOME: home, FACTORY_BOX: "vm" });
      expect(run.code).toBe(1);
      expect(run.out).toContain("copilot token: none:");
    });

    it("status shows the copilot token's age once one is stored", async () => {
      hostSays = SOUND_VM;
      await cli(["setup", "claude"], { FACTORY_HOME: home }, TOKEN);
      expect((await cli(["setup", "status"], { FACTORY_HOME: home, FACTORY_BOX: "vm" })).out).not.toContain(
        "copilot token",
      );
      await cli(["setup", "copilot", soon(90)], { FACTORY_HOME: home }, PAT);
      const run = await cli(["setup", "status"], { FACTORY_HOME: home, FACTORY_BOX: "vm" });
      expect(run.code).toBe(0);
      expect(run.out).toMatch(/copilot token: valid, 8\d days left/);
      expect(run.out).not.toContain(PAT);
    });
  });
});

describe("agent-factory review", () => {
  const set = () => ({ FACTORY_REPO: home, FACTORY_RULEBOOK: home, FACTORY_HOME: home, PATH: process.env.PATH });

  it("prints its usage without exactly a project and one change number (64)", async () => {
    for (const argv of [
      ["review"],
      ["review", "12"],
      ["review", "ledger", "abc"],
      ["review", "ledger", "1", "2"],
      ["review", "ledger", "0"],
      ["review", "../x", "12"],
    ]) {
      expect(await cli(argv, set())).toMatchObject({
        code: 64,
        err: "usage: agent-factory review <project> <number>\n",
      });
    }
  });

  it("refuses a dry run, and a setting that is set but not valid, before it reads the forge (1)", async () => {
    const cases: readonly [NodeJS.ProcessEnv, string][] = [
      [{ ...set(), FACTORY_DRY_RUN: "1" }, "FACTORY_DRY_RUN is set"],
      [{ ...set(), FACTORY_MAX_USD: "two" }, "FACTORY_MAX_USD"],
      [{ ...set(), FACTORY_MAX_RUNS: "-1" }, "FACTORY_MAX_RUNS"],
      [{ ...set(), FACTORY_REPO: "clone" }, "FACTORY_REPO must be an absolute path"],
      [{ ...set(), FACTORY_HOME: "" }, "FACTORY_HOME must be an absolute path"],
    ];
    for (const [env, reason] of cases) {
      const run = await cli(["review", "ledger", "12"], env);
      expect(run).toMatchObject({ code: 1, out: "" });
      expect(run.err).toContain(reason);
    }
  });

  it("refuses the round when it cannot tell which login the factory posts as (1)", async () => {
    const glab = join(home, "glab");
    writeFileSync(glab, "#!/bin/sh\necho down >&2\nexit 3\n", { mode: 0o755 });
    const run = await cli(["review", "ledger", "12"], { ...set(), FACTORY_PROJECT: "a/b", FACTORY_GLAB: glab });
    expect(run).toMatchObject({ code: 1, out: "" });
    expect(run.err).toContain("cannot tell which login the factory posts as");
  });
});

describe("agent-factory loop commands (#138)", () => {
  it("print their usage on wrong arguments (64)", async () => {
    const cases: readonly (readonly string[])[] = [
      ["status", "12", "aaaa1111"],
      ["ask", "x", "aaaa1111", "q"],
      ["grill", "12", "aaaa1111"],
      ["status", "ledger", "12", "aaaa1111"],
      ["ask", "../x", "12", "aaaa1111", "q"],
      ["lint-edit"],
      ["edit-scope"],
      ["edit-scope", "a", "b"],
    ];
    for (const argv of cases) {
      const run = await cli(argv, {});
      expect(run.code).toBe(64);
      expect(run.err).toContain(`usage: agent-factory ${argv[0]}`);
    }
  });

  it("text after -- that starts with - is text, not an option", async () => {
    const run = await cli(["ask", "--", "12", "aaaa1111", "- is X ok?"], {
      FACTORY_FORGE: "github",
      FACTORY_PROJECT: "ledger",
    });
    expect(run.code).toBe(1);
    expect(run.err).toContain("FACTORY_PROJECT must be owner/name");
  });

  it("lint-edit reads the tool call on stdin and skips a file outside the session's folder", async () => {
    const tool = JSON.stringify({ tool_input: { file_path: "/etc/hostname" } });
    expect(await cli(["lint-edit", "grep -n BAD"], { CLAUDE_PROJECT_DIR: home }, tool)).toEqual({
      code: 0,
      out: "",
      err: "",
    });
  });
});

describe("agent-factory edit-scope, the coordinator's hook (#676)", () => {
  it("denies an edit outside the specs folder with exit 2, and passes one inside with exit 0", async () => {
    const specs = join(home, "specs");
    const outside = JSON.stringify({ tool_input: { file_path: "/etc/hostname" } });
    const run = await cli(["edit-scope", specs], {}, outside);
    expect(run.code).toBe(2);
    expect(JSON.parse(run.out)).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(run.err).toContain("only spec drafts");
    const inside = JSON.stringify({ tool_input: { file_path: join(specs, "ledger", "spec.md") } });
    expect(await cli(["edit-scope", specs], {}, inside)).toEqual({ code: 0, out: "", err: "" });
  });
});

describe("agent-factory box (#113)", () => {
  it("prints its usage for anything but box build <project> or box cache <project>", async () => {
    const usage = "usage: agent-factory box build <project> | box cache <project>\n";
    for (const argv of [
      ["box"],
      ["box", "build"],
      ["box", "make", "ledger"],
      ["box", "build", "a", "b"],
      ["box", "cache"],
    ]) {
      expect(await cli(argv)).toMatchObject({ code: 64, err: usage });
    }
  });

  it("fails with the tool's own words when the build fails, and writes no box file", async () => {
    const run = await cli(["box", "build", "ledger"]);
    expect(run.code).toBe(1);
    expect(run.err).toContain("agent-factory box: npm pack: no CLI in this test");
  });
});

describe("agent-factory setup coordinator and coordinator (#106)", () => {
  it("writes the wall into <home>/coordinator, then starts the session there with only its settings", async () => {
    expect(await cli(["coordinator", "a", "b"])).toMatchObject({ code: 64 });
    expect(await cli(["coordinator", "x"])).toMatchObject({
      code: 1,
      err: expect.stringContaining(`no project file ${join(home, "projects", "x.json")}`),
    });
    expect(await cli(["coordinator"])).toMatchObject({
      code: 1,
      err: expect.stringContaining("setup coordinator first"),
    });
    const setup = await cli(["setup", "coordinator"]);
    expect(setup).toMatchObject({ code: 0, out: expect.stringContaining(join(home, "coordinator")) });
    started.length = 0;
    expect(await cli(["coordinator"])).toMatchObject({ code: 0 });
    expect(started).toMatchObject([
      { bin: "claude", args: ["--setting-sources", "project"], cwd: join(home, "coordinator") },
    ]);
    expect(await cli(["setup", "coordinator"], { FACTORY_HOME: home, FACTORY_BOT_HOME: "factory" })).toMatchObject({
      code: 1,
      err: expect.stringContaining("FACTORY_BOT_HOME must be an absolute path"),
    });
  });
});

describe("agent-factory plugin (#134)", () => {
  it("adds and tests a bundled forge plugin by its name, with the kit's fake gh in place of the real one", async () => {
    const bin = join(home, "bin");
    mkdirSync(bin, { mode: 0o755 });
    symlinkSync(process.execPath, join(bin, "node"));
    const env = { FACTORY_HOME: home, PATH: `${bin}:/usr/bin:/bin`, HOME: home };
    expect(await cli(["plugin", "test", "github"], env)).toMatchObject({
      code: 0,
      out: expect.stringContaining("ok   write fidelity forge.write/note (tricky text)"),
    });
    expect(await cli(["plugin", "add", "gitlab"], env)).toMatchObject({
      code: 0,
      out: expect.stringContaining("added gitlab"),
    });
  });

  it("lists none, adds a plugin by path, tests it, and records an update only for the hash it showed", async () => {
    expect(await cli(["plugin"])).toMatchObject({ code: 64 });
    expect(await cli(["plugin", "list"])).toMatchObject({ code: 0, out: "no plugins\n" });
    expect(await cli(["plugin", "add", "nope"])).toMatchObject({
      code: 1,
      err: expect.stringContaining("neither an absolute path nor a bundled plugin"),
    });
    const path = join(home, "echo", "plugin");
    mkdirSync(join(home, "echo"));
    const described = {
      protocol: 1,
      name: "echo",
      version: "1.0.0",
      capabilities: [{ name: "notify" }],
      writes: [],
    };
    writeFileSync(
      path,
      `#!${process.execPath}\nif (process.argv[2] === "describe") { process.stdout.write(${JSON.stringify(JSON.stringify(described))}); } else { let t = ""; process.stdin.on("data", (d) => (t += d)); process.stdin.on("end", () => process.stdout.write(JSON.stringify({ kind: "unsupported" }))); }\n`,
      { mode: 0o755 },
    );
    const env = { FACTORY_HOME: home, PATH: process.env.PATH };
    expect(await cli(["plugin", "add", path], env)).toMatchObject({
      code: 0,
      out: expect.stringContaining("added echo 1.0.0"),
    });
    expect(await cli(["plugin", "list"], env)).toMatchObject({
      out: expect.stringContaining("echo 1.0.0 (protocol 1): notify"),
    });
    expect(await cli(["plugin", "test", path], env)).toMatchObject({
      code: 0,
      out: expect.stringContaining("ok   handshake"),
    });
    const shown = await cli(["plugin", "update", "echo"], env);
    expect(shown).toMatchObject({ code: 3, out: expect.stringContaining("agent-factory plugin update echo ") });
    const sha = /plugin update echo ([0-9a-f]{64})/.exec(shown.out)?.[1] ?? "";
    expect(await cli(["plugin", "update", "echo", "0".repeat(64)], env)).toMatchObject({
      code: 1,
      err: expect.stringContaining("you saw"),
    });
    expect(await cli(["plugin", "update", "echo", sha], env)).toMatchObject({
      code: 0,
      out: expect.stringContaining("updated echo"),
    });
    expect(await cli(["plugin", "add", "../../etc/x"], env)).toMatchObject({
      code: 1,
      err: expect.stringContaining("neither an absolute path nor a plugin name"),
    });
  });
});

describe("agent-factory waiting", () => {
  it("takes at most one project, and says its form", async () => {
    const r = await cli(["waiting", "ledger", "extra"]);
    expect(r).toEqual({ code: 1, out: "", err: "agent-factory waiting: usage: agent-factory waiting [<project>]\n" });
  });

  it("refuses a project with no project file, before any record or ping", async () => {
    const r = await cli(["waiting", "ledger"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^agent-factory waiting: no project file .*ledger\.json/);
    expect(existsSync(join(home, "runs", "ledger"))).toBe(false);
  });
});

describe("a command --help hides still runs (#767)", () => {
  it("status, with no words, prints its own usage line, exit 64", async () => {
    const run = await cli(["status"]);
    expect(run).toMatchObject({ code: 64, out: "" });
    expect(run.err).toMatch(/^usage: agent-factory status /);
  });
});
