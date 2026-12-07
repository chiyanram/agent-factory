import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_SESSIONS, sessionArgs, sessionEnv } from "../src/core/agent/claude-writer.js";
import {
  endSession,
  keepSession,
  planSession,
  pruneSessions,
  readKeptSession,
  scrubbedSession,
  sessionArg,
  SESSION_DAYS,
  startSession,
  type SessionPlan,
} from "../src/core/agent/session.js";
import { fakeToken } from "./planted.js";
import { tempDir } from "./temp.js";

const ID = "6f1c2a8e-1b2c-4d3e-8f4a-5b6c7d8e9f00";
const NEXT = "0a1b2c3d-4e5f-4a6b-9c7d-8e9f0a1b2c3d";
const CLAUDE = { name: "claude", can: { resume: CLAUDE_SESSIONS } };
const NO_RESUME = { name: "claude", can: {} };

let root = "";
let home = "";
let repo = "";
const work = () => ({ home, project: "ledger", ticket: "PROJ-1", role: "implementer" });
const kept = (file: string) => join(home, "runs", "ledger", "PROJ-1", "sessions", file);

beforeEach(() => {
  root = tempDir("factory-session-");
  home = join(root, "home");
  repo = join(root, "clone");
  mkdirSync(join(repo, ".factory"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function cliWrote(folder: string, id: string, lines: readonly string[]): string {
  const dir = join(repo, ".factory", "agent", "projects", folder);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.jsonl`);
  writeFileSync(path, lines.join("\n"));
  return path;
}

function line(text: string): string {
  return JSON.stringify({ type: "user", message: { role: "user", content: text } });
}

async function keepFresh(lines: readonly string[]): Promise<void> {
  const plan = await startSession({ work: work(), agent: CLAUDE, repo, want: "fresh", newId: () => ID });
  cliWrote("-work", ID, lines);
  const done = await keepSession({ work: work(), agent: CLAUDE, repo, plan, now: Date.parse("2026-12-06T10:00:00Z") });
  expect(done.kind).toBe("ok");
}

describe("the Claude adapter's session contract", () => {
  it("starts a fresh run with a known id, resumes a kept one, and passes nothing without a session", () => {
    expect(sessionArgs({ kind: "fresh", id: ID })).toEqual(["--session-id", ID]);
    expect(sessionArgs({ kind: "resume", id: ID })).toEqual(["--resume", ID]);
    expect(sessionArgs({ kind: "none" })).toEqual([]);
  });

  it("points the CLI at its folder in the clone only for a run with a session, and only when it can resume", () => {
    expect(sessionEnv(CLAUDE.can, { kind: "fresh", id: ID })).toEqual({ CLAUDE_CONFIG_DIR: ".factory/agent" });
    expect(sessionEnv(CLAUDE.can, { kind: "none" })).toEqual({});
    expect(sessionEnv(NO_RESUME.can, { kind: "resume", id: ID })).toEqual({});
  });
});

describe("the session store: which session a run starts with", () => {
  it("runs a CLI without can.resume fresh, with no id", async () => {
    const plan = await planSession({ work: work(), agent: NO_RESUME, repo, want: "resume" });
    expect(plan).toEqual({ kind: "none" });
    expect(sessionArg(plan)).toEqual({ kind: "none" });
  });

  it("starts a new judgment fresh with a new id, even when a session is kept", async () => {
    await keepFresh([line("remember OTTER-7")]);
    const plan = await planSession({ work: work(), agent: CLAUDE, repo, want: "fresh", newId: () => NEXT });
    expect(plan).toMatchObject({ kind: "fresh", id: NEXT, why: "the run asked for a fresh session" });
    expect(sessionArg(plan)).toEqual({ kind: "fresh", id: NEXT });
  });

  it("resumes the same work's kept session, and starts fresh when nothing is kept or another CLI kept it", async () => {
    const before = await planSession({ work: work(), agent: CLAUDE, repo, want: "resume", newId: () => NEXT });
    expect(before).toMatchObject({ kind: "fresh", id: NEXT, why: "nothing is kept for this work" });
    await keepFresh([line("remember OTTER-7")]);
    const plan = await planSession({ work: work(), agent: CLAUDE, repo, want: "resume", newId: () => NEXT });
    expect(plan).toMatchObject({ kind: "resume", id: ID, runs: 1 });
    const other = await planSession({ work: work(), agent: { ...CLAUDE, name: "other" }, repo, want: "resume" });
    expect(other).toMatchObject({ kind: "fresh", why: "nothing is kept for this work" });
  });

  it("keeps one session per role: another role on the ticket starts fresh", async () => {
    await keepFresh([line("remember OTTER-7")]);
    const plan = await planSession({ work: { ...work(), role: "cleanup" }, agent: CLAUDE, repo, want: "resume" });
    expect(plan).toMatchObject({ kind: "fresh", why: "nothing is kept for this work" });
  });

  it("puts the kept transcript back where the CLI looks for it, at 0600", async () => {
    await keepFresh([line("remember OTTER-7")]);
    rmSync(join(repo, ".factory", "agent"), { recursive: true });
    const plan = await startSession({ work: work(), agent: CLAUDE, repo, want: "resume" });
    expect(plan).toMatchObject({ kind: "resume", id: ID });
    const put = join(repo, ".factory", "agent", "projects", "kept", `${ID}.jsonl`);
    expect(readFileSync(put, "utf8")).toContain("OTTER-7");
    expect(statSync(put).mode & 0o777).toBe(0o600);
  });

  it("runs fresh, with the reason, when the kept transcript cannot be put back", async () => {
    await keepFresh([line("remember OTTER-7")]);
    rmSync(kept("implementer.jsonl"));
    const plan = await startSession({ work: work(), agent: CLAUDE, repo, want: "resume", newId: () => NEXT });
    expect(plan).toMatchObject({ kind: "fresh", id: NEXT, why: "the kept session could not be put back" });
  });
});

describe("the session store: keeping the transcript after the run", () => {
  it("keeps the transcript beside the run record at 0600 in a 0700 folder, scrubbed, with the half line dropped", async () => {
    const token = fakeToken("claude-oauth");
    await keepFresh([line("remember OTTER-7"), line(`the key is ${token}`), '{"type":"assist']);
    const text = readFileSync(kept("implementer.jsonl"), "utf8");
    expect(text.trim().split("\n")).toHaveLength(2);
    expect(text).toContain("OTTER-7");
    expect(text).not.toContain(token);
    expect(text).toContain("[scrubbed]");
    expect(statSync(kept("implementer.jsonl")).mode & 0o777).toBe(0o600);
    expect(statSync(kept("implementer.json")).mode & 0o777).toBe(0o600);
    expect(statSync(kept("")).mode & 0o777).toBe(0o700);
    expect(await readKeptSession(work())).toEqual({ cli: "claude", id: ID, runs: 1, at: "2026-12-06T10:00:00.000Z" });
  });

  it("counts the runs a resumed session holds", async () => {
    await keepFresh([line("remember OTTER-7")]);
    const plan = await startSession({ work: work(), agent: CLAUDE, repo, want: "resume" });
    const put = join(repo, ".factory", "agent", "projects", "kept", `${ID}.jsonl`);
    writeFileSync(put, `${readFileSync(put, "utf8")}${line("and now the fix")}\n`);
    await keepSession({ work: work(), agent: CLAUDE, repo, plan, now: Date.parse("2026-12-06T11:00:00Z") });
    expect(await readKeptSession(work())).toMatchObject({ id: ID, runs: 2 });
    expect(readFileSync(kept("implementer.jsonl"), "utf8")).toContain("and now the fix");
  });

  it("changes nothing kept when the CLI wrote no transcript, such as a run whose runner never started", async () => {
    await keepFresh([line("remember OTTER-7")]);
    const plan = await planSession({ work: work(), agent: CLAUDE, repo, want: "fresh", newId: () => NEXT });
    rmSync(join(repo, ".factory", "agent"), { recursive: true });
    expect(await keepSession({ work: work(), agent: CLAUDE, repo, plan, now: 0 })).toEqual({ kind: "none" });
    expect(await readKeptSession(work())).toMatchObject({ id: ID });
  });

  it("keeps nothing for a run with no session", async () => {
    const plan: SessionPlan = { kind: "none" };
    expect(await keepSession({ work: work(), agent: NO_RESUME, repo, plan, now: 0 })).toEqual({ kind: "none" });
    expect(existsSync(kept(""))).toBe(false);
  });

  it("drops the work's older session when the new transcript is too large or empty, so the next run starts fresh", async () => {
    await keepFresh([line("remember OTTER-7")]);
    const plan = await planSession({ work: work(), agent: CLAUDE, repo, want: "fresh", newId: () => NEXT });
    cliWrote("-work", NEXT, [line("x".repeat(200))]);
    const big = await keepSession({ work: work(), agent: CLAUDE, repo, plan, now: 0, max: 100 });
    expect(big).toEqual({ kind: "failed", reason: "the session is over 100 bytes" });
    expect(existsSync(kept("implementer.jsonl"))).toBe(false);
    expect(await readKeptSession(work())).toBeUndefined();
    cliWrote("-work", NEXT, ["not json"]);
    const empty = await keepSession({ work: work(), agent: CLAUDE, repo, plan, now: 0 });
    expect(empty).toEqual({ kind: "failed", reason: "the session the CLI wrote holds no line" });
  });

  it("refuses a role or ticket that is not a plain name", async () => {
    const plan = await planSession({ work: work(), agent: CLAUDE, repo, want: "fresh", newId: () => ID });
    cliWrote("-work", ID, [line("x")]);
    const bad = { ...work(), role: "../x" };
    expect(await keepSession({ work: bad, agent: CLAUDE, repo, plan, now: 0 })).toMatchObject({ kind: "failed" });
    expect(await readKeptSession(bad)).toBeUndefined();
  });

  it("writes one session line into the trace after a run whose CLI wrote a transcript", async () => {
    const plan = await planSession({ work: work(), agent: CLAUDE, repo, want: "fresh", newId: () => ID });
    const lines: string[] = [];
    await endSession({ work: work(), agent: CLAUDE, repo, plan, now: 0, note: (l) => lines.push(l) });
    expect(lines).toEqual([]);
    cliWrote("-work", ID, [line("x")]);
    await endSession({ work: work(), agent: CLAUDE, repo, plan, now: 0, note: (l) => lines.push(l) });
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([
      { type: "session", id: ID, resumed: false, why: "the run asked for a fresh session", kept: true },
    ]);
  });
});

describe("the session store: the prune", () => {
  it("deletes a session not kept again for 30 days, and leaves a newer one", async () => {
    await keepFresh([line("remember OTTER-7")]);
    const now = Date.now();
    const old = (now - (SESSION_DAYS + 1) * 24 * 60 * 60_000) / 1000;
    utimesSync(kept("implementer.jsonl"), old, old);
    utimesSync(kept("implementer.json"), old, old);
    writeFileSync(kept("cleanup.json"), "{}\n");
    expect(await pruneSessions({ home, project: "ledger", now })).toEqual({ problems: [] });
    expect(existsSync(kept("implementer.jsonl"))).toBe(false);
    expect(existsSync(kept("implementer.json"))).toBe(false);
    expect(existsSync(kept("cleanup.json"))).toBe(true);
  });

  it("refuses a project that is not a plain name", async () => {
    expect(await pruneSessions({ home, project: "../x", now: 0 })).toEqual({
      problems: ['"../x" is not a plain name'],
    });
  });
});

describe("scrubbedSession", () => {
  it("keeps each JSON line, scrubbed, and drops the rest", () => {
    expect(scrubbedSession(`${line("a")}\n\nnot json\n${line("b")}`)).toBe(`${line("a")}\n${line("b")}\n`);
    expect(scrubbedSession("")).toBe("");
  });
});
