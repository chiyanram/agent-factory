import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { knownTokens, noSecretsPushed, prVerdict, scanText, type Scan } from "../src/core/secret-scan.js";
import { tempDir } from "./temp.js";
import { fakeToken } from "./planted.js";

const CLAUDE = fakeToken("claude-oauth", `${"AbCd0123_-".repeat(9)}xyzQ`);
const COPILOT = fakeToken("github-fine", `11ABCDEFG0${"a1B2c3D4e5".repeat(8)}`);
const ODD = `model-${"Zz9".repeat(10)}`;

function scanOf(known: readonly string[] = []): Scan & { readonly said: string[] } {
  const said: string[] = [];
  return { known, observe: (line) => said.push(line), said };
}

describe("scanText", () => {
  it("finds a Claude or Copilot model token's shape, or the run's own token by its value, on the enforce rung", () => {
    expect(scanText(`x\nconst t = "${CLAUDE}";\n`, "a.ts", [])).toEqual([
      { rung: "enforce", rule: "a Claude token's shape", where: "a.ts:2" },
    ]);
    expect(scanText(`COPILOT=${COPILOT}`, "pr.md", [])).toEqual([
      { rung: "enforce", rule: "a Copilot token's shape", where: "pr.md:1" },
    ]);
    expect(scanText(`see ${ODD} here`, "pr.md", [ODD])).toEqual([
      { rung: "enforce", rule: "the run's model token", where: "pr.md:1" },
    ]);
  });

  it("puts any other secret shape scrub.ts knows on the observe rung, and finds nothing in clean text", () => {
    expect(scanText("password = hunter2hunter2", "b.ts", [])).toEqual([
      { rung: "observe", rule: "a secret's shape (scrub.ts)", where: "b.ts:1" },
    ]);
    expect(scanText(`fixture ${fakeToken("claude-oauth", "short")}`, "c.ts", [])).toEqual([
      { rung: "observe", rule: "a secret's shape (scrub.ts)", where: "c.ts:1" },
    ]);
    expect(scanText("## Why\nRefuse a reserved loan.\n", "pr.md", [ODD])).toEqual([]);
  });

  it("takes only the model token variables of a login as known, and none shorter than a token", () => {
    expect(
      knownTokens({ CLAUDE_CODE_OAUTH_TOKEN: ODD, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1", OTHER: "x".repeat(40) }),
    ).toEqual([ODD]);
    expect(knownTokens({ COPILOT_GITHUB_TOKEN: COPILOT })).toEqual([COPILOT]);
    expect(knownTokens({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test" })).toEqual([]);
  });
});

describe("prVerdict", () => {
  it("refuses a pr.md holding a model token, naming the line and never the token", () => {
    const scan = scanOf([ODD]);
    const verdict = prVerdict(`## Why\nthe token is ${ODD}\n`, scan);
    expect(verdict).toMatchObject({ kind: "failed", reason: expect.stringContaining("pr.md:2") });
    expect(JSON.stringify(verdict)).not.toContain(ODD);
  });

  it("logs a pr.md secret on the observe rung and lets it through; a clean one says nothing", () => {
    const scan = scanOf();
    expect(prVerdict("api_key: abcdef123456\n", scan)).toEqual({ kind: "ok" });
    expect(scan.said).toEqual(["secret scan, observe: pr.md:1 holds a secret's shape (scrub.ts); posted scrubbed\n"]);
    const quiet = scanOf();
    expect(prVerdict("## Why\nclean\n", quiet)).toEqual({ kind: "ok" });
    expect(quiet.said).toEqual([]);
  });
});

describe("noSecretsPushed", () => {
  let repo = "";
  const env = (): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH,
    HOME: repo,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "w",
    GIT_AUTHOR_EMAIL: "w@x",
    GIT_COMMITTER_NAME: "w",
    GIT_COMMITTER_EMAIL: "w@x",
  });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { env: env(), encoding: "utf8" }).trim();
  beforeEach(() => {
    repo = tempDir("factory-secret-scan-");
    git("init", "-q");
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  function commit(path: string, content: string, message = `change ${path}`): string {
    mkdirSync(join(repo, path, ".."), { recursive: true });
    writeFileSync(join(repo, path), content);
    git("add", "-f", path);
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  }

  it("pushes a clean diff as before and logs nothing", async () => {
    const base = commit("a.txt", "a\n");
    const clean = commit("src/b.ts", "export const b = 1;\n");
    const scan = scanOf([ODD]);
    expect(await noSecretsPushed(env(), scan)({ repo, commit: clean, lease: { kind: "sha", sha: base } })).toEqual({
      kind: "ok",
    });
    expect(scan.said).toEqual([]);
  });

  it("refuses a commit that adds a model token's shape, naming commit, file and line, never the token", async () => {
    const base = commit("a.txt", "a\n");
    const bad = commit("src/c.ts", `one\ntwo\nconst t = "${CLAUDE}";\n`);
    const verdict = await noSecretsPushed(env(), scanOf())({ repo, commit: bad, lease: { kind: "sha", sha: base } });
    expect(verdict).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining(`commit ${bad.slice(0, 8)} src/c.ts:3 holds a Claude token's shape`),
    });
    expect(JSON.stringify(verdict)).not.toContain(CLAUDE);
    expect(await noSecretsPushed(env(), scanOf())({ repo, commit: bad, lease: { kind: "absent" } })).toMatchObject({
      kind: "failed",
    });
  });

  it("refuses the run's own token by its value, in a file or a commit message, and in a line that starts with ++", async () => {
    const base = commit("a.txt", "a\n");
    const inFile = commit("notes.txt", `++ ${ODD}\n`);
    const scan = scanOf([ODD]);
    expect(
      await noSecretsPushed(env(), scan)({ repo, commit: inFile, lease: { kind: "sha", sha: base } }),
    ).toMatchObject({ kind: "failed", reason: expect.stringContaining("notes.txt:1 holds the run's model token") });
    const said = commit("d.txt", "d\n", `feat: d\n\nleaked ${ODD}`);
    expect(
      await noSecretsPushed(env(), scan)({ repo, commit: said, lease: { kind: "sha", sha: inFile } }),
    ).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining(`commit ${said.slice(0, 8)} message:3 holds the run's model token`),
    });
  });

  it("scans only what the push adds: a token the branch removes goes through", async () => {
    const base = commit("a.txt", `${COPILOT}\n`);
    const removed = commit("a.txt", "gone\n");
    expect(
      await noSecretsPushed(env(), scanOf())({ repo, commit: removed, lease: { kind: "sha", sha: base } }),
    ).toEqual({ kind: "ok" });
  });

  it("logs another secret's shape on the observe rung, without its text, and pushes", async () => {
    const base = commit("a.txt", "a\n");
    const seen = commit("config/app.env", "DB_PASSWORD=hunter2hunter2\n");
    const scan = scanOf();
    expect(await noSecretsPushed(env(), scan)({ repo, commit: seen, lease: { kind: "sha", sha: base } })).toEqual({
      kind: "ok",
    });
    expect(scan.said).toEqual([
      `secret scan, observe: commit ${seen.slice(0, 8)} config/app.env:1 holds a secret's shape (scrub.ts); pushed anyway\n`,
    ]);
  });
});
