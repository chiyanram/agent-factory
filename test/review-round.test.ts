import { FLOOR } from "../src/core/review/never.js";
import { readActOn } from "../src/core/review/act-on.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { Done } from "../src/core/forge/api.js";
import type { Change, Forge } from "../src/core/forge/types.js";
import type { Note } from "../src/core/notes.js";
import { renderPost, type Post } from "../src/core/post.js";
import { readAnswer } from "../src/core/agent/claude.js";
import type { Model, ModelResult, ModelRun } from "../src/core/review/model.js";
import { reviewRound } from "../src/core/review/round.js";
import type { ReviewSetup } from "../src/core/review/types.js";
import { reviewStep, worstCase } from "../src/core/review/step.js";
import { REVIEW_MODELS } from "../src/core/review/pinned.js";
import { reviewPrompts } from "../src/core/review/settings.js";
import { readCard } from "../src/core/process/cards.js";
import type { RoundPart } from "../src/core/dispatch/spend.js";
import type { RunInput } from "../src/core/dispatch/steps.js";
import { approveSpec, changeAt, project, RULEBOOK, specText, writeSpec, type Project } from "./review-repo.js";
import { fakeToken } from "./planted.js";
import { laneSections } from "./spec-facts.js";

let p: Project;
beforeEach(() => {
  p = project();
  approveSpec(home());
});

const home = (): string => join(p.root, "factory");
afterEach(() => rmSync(p.root, { recursive: true, force: true }));

const FINDING = {
  axis: "standards",
  kind: "rule",
  file: "code/svc/Main.java",
  line: 1,
  rule: "ERR1",
  category: "bug",
  severity: "blocker",
  grade: "walked",
  evidence: "add(1, 1) returns 2 at svc/Main.java:1",
  finding: "returns 2",
  fix: "return the sum",
};

type Seen = {
  readonly run: ModelRun;
  readonly files: readonly string[];
  readonly findings: string;
  readonly plain: string;
};

function walk(dir: string): readonly string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => !d.isDirectory())
    .map((d) => relative(dir, join(d.parentPath, d.name)));
}

function model(script: readonly unknown[], seen: Seen[]): Model {
  return async (run): Promise<ModelResult> => {
    const findings = existsSync(join(run.folder, "findings.json"))
      ? readFileSync(join(run.folder, "findings.json"), "utf8")
      : "";
    const plainPath = join(run.folder, "code", "plain.txt");
    seen.push({
      run,
      files: walk(run.folder),
      findings,
      plain: existsSync(plainPath) ? readFileSync(plainPath, "utf8") : "",
    });
    const output = script[seen.length - 1];
    return output === undefined
      ? { kind: "failed", reason: "no scripted answer", answer: undefined }
      : { kind: "ok", value: { output, answer: { usage: { input_tokens: 10 } }, costUsd: 0.1, tokens: 10 } };
  };
}

type Log = { posts: string[]; threads: string[]; labels: string[] };

function forge(
  log: Log,
  over: {
    readonly change?: Change;
    readonly moveTo?: string;
    readonly notes?: Note[];
    readonly threadFails?: boolean;
    readonly failThread?: number;
    readonly labelFails?: boolean;
  } = {},
): Forge {
  const notes: Note[] = over.notes ?? [];
  let calls = 0;
  let threadCalls = 0;
  const text = (post: Post) => {
    const r = renderPost(post);
    return r.kind === "ok" ? r.text : r.reason;
  };
  const failed = async (): Promise<{ kind: "failed"; reason: string }> => ({ kind: "failed", reason: "not used" });
  return {
    name: "gitlab",
    mark: "!",
    me: async () => ({ kind: "ok", value: "ram" }),
    change: async () => {
      calls += 1;
      const base = over.change ?? changeAt(p.head2);
      return { kind: "ok", value: calls > 1 && over.moveTo !== undefined ? { ...base, sha: over.moveTo } : base };
    },
    defaultBranch: async () => ({ kind: "ok", value: "main" }),
    branchExists: async () => ({ kind: "ok", value: false }),
    branchState: async () => ({ kind: "ok", value: "none" }),
    issueState: async () => ({ kind: "ok", value: "open" }),
    issueBody: failed,
    setIssueBody: failed,
    landed: failed,
    openChange: failed,
    notes: async () => ({ kind: "ok", value: [...notes] }),
    setBody: async () => ({ kind: "failed", reason: "the review does not set a body" }),
    note: async ({ post }): Promise<Done> => {
      const body = text(post);
      log.posts.push(body);
      notes.push({ body, author: { name: "ram" }, at: new Date().toISOString() });
      return { kind: "ok" };
    },
    status: failed,
    ciConfig: failed,
    lineFinding: async ({ at, post }): Promise<Done> => {
      threadCalls += 1;
      if (threadCalls === over.failThread) {
        return { kind: "failed", reason: "github: HTTP 502" };
      }
      log.threads.push(`${at.file}:${at.line} ${text(post)}`);
      return over.threadFails === true ? { kind: "failed", reason: "github: HTTP 502" } : { kind: "ok" };
    },
    addLabel: async ({ label }): Promise<Done> => {
      log.labels.push(label);
      return over.labelFails === true ? { kind: "failed", reason: "github: HTTP 502" } : { kind: "ok" };
    },
    removeLabel: failed,
    waiting: failed,
    claimed: failed,
    changes: failed,
    failedJobs: failed,
    retryJobs: failed,
  };
}

const PROMPTS = {
  find: join(import.meta.dirname, "..", "prompts", "review-find.md"),
  verify: join(import.meta.dirname, "..", "prompts", "roles", "verify-pass.md"),
};

const LIMITS = {
  finder: { minutes: 11, setting: "FACTORY_FINDER_MINUTES" },
  verify: { minutes: 12, setting: "FACTORY_VERIFY_MINUTES" },
};

function setup(f: Forge, m: Model, over: Partial<ReviewSetup> = {}): ReviewSetup {
  return {
    forge: f,
    number: 12,
    factory: "ram",
    label: "agent::claimed",
    repo: p.clone,
    env: p.env,
    home: home(),
    project: "ledger",
    plugins: [{ label: "rulebook", dir: RULEBOOK }],
    packDir: join(p.root, "packs"),
    recordsDir: join(p.root, "records"),
    runsDir: join(p.root, "runs"),
    sessions: async () => ({ kind: "ok", value: [] }),
    maxRuns: 2,
    maxFinders: 4,
    prompts: PROMPTS,
    models: { find: "sonnet", rule: "sonnet", logic: "opus" },
    maxUsd: "2",
    limits: LIMITS,
    model: m,
    ...over,
  };
}

const findAnswer = (findings: readonly unknown[]) => ({ findings });

function doorProject(): void {
  mkdirSync(join(home(), "projects"), { recursive: true });
  writeFileSync(join(home(), "projects", "ledger.json"), JSON.stringify({ lanes: { oneWayDoor: ["svc/**"] } }));
}
const verdicts = (v: readonly unknown[]) => ({ verdicts: v });
const fresh = (): Log => ({ posts: [], threads: [], labels: [] });

describe("reviewRound", () => {
  it("runs one finder and one verify pass on the logic model below the one-way door, then posts threads and one summary", async () => {
    const log = fresh();
    const seen: Seen[] = [];
    const logic = {
      ...FINDING,
      kind: "logic",
      axis: "spec",
      rule: "correctness",
      category: "speculative",
      finding: "AC1 not met",
    };
    const m = model(
      [
        findAnswer([FINDING, logic]),
        verdicts([
          { id: "F1", bucket: "act_on", why: "real" },
          { id: "F2", bucket: "consider", why: "judgment" },
        ]),
      ],
      seen,
    );
    const out = await reviewRound(setup(forge(log), m));
    expect(out).toMatchObject({
      kind: "ok",
      value: { kind: "posted", round: 1, head: p.head2, counts: { act_on: 1, consider: 1, noted: 0, dismissed: 0 } },
    });
    expect(seen.map((s) => s.run.model)).toEqual(["sonnet", "opus"]);
    expect(seen.map((s) => s.run.part)).toEqual([{ kind: "finder", lens: "baseline" }, { kind: "verify pass" }]);
    expect(JSON.parse(seen[1]?.findings ?? "[]").map((f: { id: string }) => f.id)).toEqual(["F1", "F2"]);
    expect(seen.every((s) => s.run.maxUsd === "2" && s.run.name === "reviewer-12")).toBe(true);
    expect(seen.map((s) => s.run.limit)).toEqual([LIMITS.finder, LIMITS.verify]);
    expect(log.threads).toHaveLength(2);
    expect(log.threads[0]).toMatch(
      /^svc\/Main\.java:1 \[reviewer\] Act on F1 \(blocker, bug, ERR1\): returns 2\n\n- Fix: return the sum\n- Evidence: walked · add\(1, 1\) returns 2 at svc\/Main\.java:1$/,
    );
    const summary = log.posts.at(-1) ?? "";
    expect(summary.split("\n")[0]).toMatch(
      new RegExp(
        `^\\[reviewer\\] round 1 · head ${p.head2} · patch-id [0-9a-f]+ · Act on 1 · Consider 1 · Noted 0 · Dismissed 0$`,
      ),
    );
    expect(summary).toContain("- Standards · Act on F1 svc/Main.java:1 ERR1 (bug): returns 2 (real)");
    expect(summary).toContain("- Spec · Consider F2 svc/Main.java:1 correctness (speculative): AC1 not met (judgment)");
    expect(readdirSync(join(p.root, "runs"))).toEqual([]);
  });

  it("verifies once per kind on a one-way door: rule findings on the rule model, logic on the logic model", async () => {
    doorProject();
    const seen: Seen[] = [];
    const logic = { ...FINDING, kind: "logic", axis: "spec", rule: "correctness", finding: "AC1 not met", line: 2 };
    const m = model(
      [
        findAnswer([FINDING, logic]),
        verdicts([{ id: "F1", bucket: "act_on", why: "real" }]),
        verdicts([{ id: "F2", bucket: "consider", why: "judgment" }]),
      ],
      seen,
    );
    const out = await reviewRound(setup(forge(fresh()), m));
    expect(out).toMatchObject({ kind: "ok", value: { counts: { act_on: 1, consider: 1 } } });
    expect(seen.map((s) => s.run.model)).toEqual(["opus", "sonnet", "opus"]);
    expect(seen.slice(1).map((s) => JSON.parse(s.findings).map((f: { id: string }) => f.id))).toEqual([["F1"], ["F2"]]);
  });

  it("gives the verify pass the verify-pass role card's body, the card the design review reads too", async () => {
    const seen: Seen[] = [];
    await reviewRound(setup(forge(fresh()), model([findAnswer([FINDING]), verdicts([])], seen)));
    const card = await readCard("verify-pass");
    if (card.kind !== "ok") throw new Error(card.reason);
    const prompt = seen[1]?.run.prompt ?? "";
    expect(prompt).toContain(card.value.body);
    expect(prompt).not.toContain("role: verify-pass");
    expect(prompt).not.toContain("must_not_see:");
    expect(reviewPrompts({}).verify).toBe(card.value.from);
    expect(existsSync(join(import.meta.dirname, "..", "prompts", "review-verify.md"))).toBe(false);
  });

  it("quotes the approved spec's criterion a Spec finding fails, in its thread and the summary (#219)", async () => {
    const log = fresh();
    const spec = { ...FINDING, axis: "spec", rule: "AC2", finding: "an empty order totals 1" };
    const stray = { ...FINDING, axis: "spec", rule: "AC9", finding: "names a criterion the spec lacks" };
    const standards = { ...FINDING, line: 2, rule: "AC2" };
    const m = model(
      [
        findAnswer([spec, stray, standards]),
        verdicts([
          { id: "F1", bucket: "act_on", why: "real" },
          { id: "F2", bucket: "consider", why: "maybe" },
          { id: "F3", bucket: "consider", why: "maybe" },
        ]),
      ],
      [],
    );
    await reviewRound(setup(forge(log), m));
    expect(log.threads[0]).toContain("- Criterion: 2. SPEC-AC2: an empty order totals 0.\n- Fix: return the sum");
    expect(log.threads[1]).toContain("- Criterion: AC9 is not in the approved spec");
    expect(log.threads[2]).not.toContain("Criterion");
    const summary = log.posts.at(-1) ?? "";
    expect(summary).toContain(
      "- Spec · Act on F1 svc/Main.java:1 AC2 (bug): an empty order totals 1 (real) · criterion 2. SPEC-AC2: an empty order totals 0.",
    );
    expect(summary).toContain("- Standards · Consider F3 svc/Main.java:2 AC2 (bug): returns 2 (maybe)\n");
  });

  it("shows each run the pack and the whole head, never a rule file, a symlink or a .gitattributes rewrite", async () => {
    p.git("checkout", "-q", "factory/PROJ-1");
    p.write("CLAUDE.md", "MR RULES");
    p.write(".claude/settings.json", "{}");
    p.write("other/untouched.txt", "untouched\n");
    p.write(".gitattributes", "secret.txt export-ignore\nplain.txt ident\n");
    p.write("secret.txt", "kept\n");
    p.write("plain.txt", "$Id$\n");
    p.git("add", "-A");
    p.git("commit", "-q", "-m", "rules");
    const { symlinkSync } = await import("node:fs");
    symlinkSync("CLAUDE.md", join(p.clone, "link.md"));
    p.git("add", "-A");
    p.git("commit", "-q", "-m", "link");
    p.git("push", "-q", "origin", "factory/PROJ-1");
    const head = p.git("rev-parse", "HEAD");
    p.git("checkout", "-q", "main");
    const seen: Seen[] = [];
    await reviewRound(setup(forge(fresh(), { change: changeAt(head) }), model([findAnswer([])], seen)));
    const files = seen[0]?.files ?? [];
    expect(files).toContain("pack.md");
    expect(files).toContain("code/other/untouched.txt");
    expect(files).toContain("code/secret.txt");
    expect(files.some((f) => /CLAUDE\.md|AGENTS\.md|\.claude\/|link\.md|\.gitattributes/.test(f))).toBe(false);
    expect(seen[0]?.plain).toBe("$Id$\n");
  });

  it("keeps a finding the verify pass skipped as Consider, renumbers duplicate ids, and drops a code/ prefix", async () => {
    const log = fresh();
    const seen: Seen[] = [];
    const m = model(
      [
        findAnswer([
          { ...FINDING, id: "F1" },
          { ...FINDING, id: "F1", rule: "ERR2", finding: "second" },
        ]),
        verdicts([{ id: "F1", bucket: "dismissed", why: "no" }]),
      ],
      seen,
    );
    await reviewRound(setup(forge(log), m));
    expect(JSON.parse(seen[1]?.findings ?? "[]").map((f: { id: string; file: string }) => `${f.id} ${f.file}`)).toEqual(
      ["F1 svc/Main.java", "F2 svc/Main.java"],
    );
    expect(log.posts.at(-1)).toContain(
      "Consider F2 svc/Main.java:1 ERR2 (bug): second (the verify pass gave no verdict)",
    );
  });

  it("zero findings still posts the summary and says it is not a pass (#118)", async () => {
    const log = fresh();
    await reviewRound(setup(forge(log), model([findAnswer([])], [])));
    expect(log.posts.at(-1)).toContain("No findings. That is not a pass: the human still reviews before merge");
    expect(log.threads).toEqual([]);
  });

  it("AC-6 refuses before any model run when no listed plugin holds a baseline skill, naming each, and posts nothing", async () => {
    const empty = { label: "team@acme", dir: join(p.root, "empty-plugin") };
    mkdirSync(join(empty.dir, "skills", "flow"), { recursive: true });
    for (const plugins of [[], [empty]]) {
      const log = fresh();
      const seen: Seen[] = [];
      expect(await reviewRound(setup(forge(log), model([], seen), { plugins }))).toMatchObject({
        kind: "failed",
        reason: expect.stringMatching(/the review baseline has no skill left.*SKILL\.md for crq, code/),
      });
      expect({ posts: log.posts, runs: seen.length }).toEqual({ posts: [], runs: 0 });
    }
    const log = fresh();
    await reviewRound(
      setup(forge(log), model([findAnswer([])], []), { plugins: [empty, { label: "rulebook", dir: RULEBOOK }] }),
    );
    expect(log.posts.at(-1)).toContain("No findings");
  });

  it("AC-1 gives each finder and verify run a copy of skills/crq and skills/code from the plugin", async () => {
    const seen: Seen[] = [];
    await reviewRound(setup(forge(fresh()), model([findAnswer([FINDING]), verdicts([])], seen)));
    expect(seen.length).toBeGreaterThan(1);
    for (const s of seen) {
      expect(s.files).toEqual(
        expect.arrayContaining(["skills/crq/SKILL.md", "skills/code/SKILL.md", "skills/code/references/smells.md"]),
      );
    }
  });

  it("AC-5 runs with a baseline skill missing, records it on the outcome and the summary, and copies only the rest", async () => {
    const partial = join(p.root, "partial-rulebook");
    cpSync(RULEBOOK, partial, { recursive: true });
    rmSync(join(partial, "skills", "crq", "SKILL.md"));
    const log = fresh();
    const seen: Seen[] = [];
    const out = await reviewRound(
      setup(forge(log), model([findAnswer([])], seen), { plugins: [{ label: "rulebook", dir: partial }] }),
    );
    expect(out).toMatchObject({ kind: "ok", value: { kind: "posted", skillsMissing: ["crq"] } });
    expect(log.posts.at(-1)).toContain("Skills missing · crq");
    expect(seen[0]?.files).toContain("skills/code/SKILL.md");
    expect(seen[0]?.files.some((f) => f.startsWith("skills/crq/"))).toBe(false);
  });

  it("AC-5 gives each finder and verify run a copy of each skill an AGENTS.md points at, file for file", async () => {
    const seen: Seen[] = [];
    await reviewRound(setup(forge(fresh()), model([findAnswer([FINDING]), verdicts([])], seen)));
    expect(seen.length).toBeGreaterThan(1);
    for (const s of seen) {
      expect(s.files).toEqual(
        expect.arrayContaining(["skills/testing/SKILL.md", "skills/testing/references/llm-tests.md"]),
      );
    }
  });

  it("sends the engine's floor ahead of every pass, even when the instructions file leaves the Never list out (#185)", async () => {
    const bare = join(p.root, "bare-find.md");
    writeFileSync(bare, "Find what breaks. Report each finding.\n");
    const seen: Seen[] = [];
    await reviewRound(
      setup(forge(fresh()), model([findAnswer([FINDING]), verdicts([])], seen), {
        prompts: { find: bare, verify: PROMPTS.verify },
      }),
    );
    expect(seen.map((s) => s.run.prompt.startsWith(FLOOR))).toEqual([true, true]);
    expect(seen[0]?.run.prompt).toContain("approve or merge");
    expect(seen[0]?.run.prompt.endsWith("Find what breaks. Report each finding.\n")).toBe(true);
  });

  it("a head that moved during the review posts nothing: MOVED", async () => {
    const log = fresh();
    const out = await reviewRound(
      setup(
        forge(log, { moveTo: "f".repeat(40) }),
        model([findAnswer([FINDING]), verdicts([{ id: "F1", bucket: "act_on", why: "x" }])], []),
      ),
    );
    expect(out).toMatchObject({ kind: "ok", value: { kind: "moved", from: p.head2, to: "f".repeat(40) } });
    expect(log.posts).toEqual([]);
    expect(log.threads).toEqual([]);
  });

  it("the same patch-id reuses the last verdict with no model run; with Act on open, no progress goes to the human", async () => {
    const log = fresh();
    const f = forge(log);
    await reviewRound(
      setup(f, model([findAnswer([FINDING]), verdicts([{ id: "F1", bucket: "act_on", why: "x" }])], [])),
    );
    expect(await reviewRound(setup(f, model([], [])))).toMatchObject({ kind: "ok", value: { kind: "already" } });
    p.git("checkout", "-q", "factory/PROJ-1");
    p.git("commit", "-q", "--amend", "-m", "same patch, new message");
    p.git("push", "-q", "-f", "origin", "factory/PROJ-1");
    const head = p.git("rev-parse", "HEAD");
    p.git("checkout", "-q", "main");
    const seen: Seen[] = [];
    const labelsBefore = log.labels.length;
    const again = forge(log, {
      change: changeAt(head),
      notes: log.posts.map((body) => ({ body, author: { name: "ram" }, at: "2026-11-07T10:00:00Z" })),
    });
    const out = await reviewRound(setup(again, model([], seen)));
    expect(out).toMatchObject({ kind: "ok", value: { kind: "no-progress" } });
    expect(seen).toEqual([]);
    expect(log.labels.slice(labelsBefore)).toEqual(["needs-human"]);
    expect(log.posts.at(-1)).toMatch(new RegExp(`^\\[reviewer\\] round 1 reused · head ${head} · patch-id`));
  });

  it("notes a finding that cites a missing file or a line past the end, and posts no thread for it (#485)", async () => {
    const log = fresh();
    const gone = { ...FINDING, file: "code/svc/Gone.java", finding: "cites a missing file" };
    const past = { ...FINDING, line: 99, rule: "ERR2", finding: "cites a line past the end" };
    const m = model(
      [
        findAnswer([FINDING, gone, past]),
        verdicts([
          { id: "F1", bucket: "act_on", why: "real" },
          { id: "F2", bucket: "act_on", why: "real" },
          { id: "F3", bucket: "consider", why: "maybe" },
        ]),
      ],
      [],
    );
    const out = await reviewRound(setup(forge(log), m));
    expect(out).toMatchObject({ value: { counts: { act_on: 1, consider: 0, noted: 2 }, citesNotFound: 2 } });
    expect(log.threads).toHaveLength(1);
    const summary = log.posts.at(-1) ?? "";
    expect(summary).toContain(
      "svc/Gone.java:1 ERR1 (bug): cites a missing file (cite not found: svc/Gone.java is not in the reviewed commit)",
    );
    expect(summary).toContain("(cite not found: svc/Main.java:99 is past the end of the file (2 lines))");
  });

  it("a token a finder repeats in its answer never reaches the saved reviewer pass files", async () => {
    const token = "ghp_PLANTEDPLANTEDPLANTED1234";
    const leaky = { ...FINDING, finding: `the log prints GH_TOKEN=${token}`, evidence: `export GH_TOKEN=${token}` };
    const inner = model([findAnswer([leaky]), verdicts([{ id: "F1", bucket: "act_on", why: `holds: ${token}` }])], []);
    const m: Model = async (run) => {
      const r = await inner(run);
      return r.kind === "ok"
        ? {
            ...r,
            value: { ...r.value, answer: { usage: { input_tokens: 10 }, result: JSON.stringify(r.value.output) } },
          }
        : r;
    };
    await reviewRound(setup(forge(fresh()), m));
    const dir = join(p.root, "records", "12", p.head2);
    const files = readdirSync(dir).filter((f) => f.startsWith("reviewer-") && f.endsWith(".jsonl"));
    expect(files.length).toBeGreaterThan(0);
    const saved = files.map((f) => readFileSync(join(dir, f), "utf8")).join("");
    expect(saved).not.toContain(token);
    expect(saved).toContain("[scrubbed]");
  });

  it("the next full round rates the last round's Act on and Consider findings: acted on when a commit changed their region (#220)", async () => {
    const log = fresh();
    const far = { ...FINDING, kind: "logic", axis: "spec", file: "code/docs/design/order.md", line: 1 };
    const first = await reviewRound(
      setup(
        forge(log),
        model(
          [
            findAnswer([FINDING, far]),
            verdicts([{ id: "F1", bucket: "act_on", why: "real" }]),
            verdicts([{ id: "F2", bucket: "consider", why: "maybe" }]),
          ],
          [],
        ),
      ),
    );
    expect(first).toMatchObject({ kind: "ok", value: { kind: "posted", round: 1, acted: "none" } });
    p.git("checkout", "-q", "factory/PROJ-1");
    p.write("svc/Main.java", "class Main { int total() { return 3; } }\n");
    const head = p.commitAll("fix the sum");
    p.git("push", "-q", "origin", "factory/PROJ-1");
    p.git("checkout", "-q", "main");
    const notes = log.posts.map((body) => ({ body, author: { name: "ram" }, at: "2026-11-07T10:00:00Z" }));
    const second = await reviewRound(setup(forge(log, { change: changeAt(head), notes }), model([findAnswer([])], [])));
    expect(second).toMatchObject({
      kind: "ok",
      value: {
        kind: "posted",
        round: 2,
        acted: {
          since: p.head2,
          rows: [
            { id: "F1", lens: "rule", category: "bug", bucket: "act_on", file: "svc/Main.java", line: 1, acted: true },
            {
              id: "F2",
              lens: "logic",
              category: "bug",
              bucket: "consider",
              file: "docs/design/order.md",
              line: 1,
              acted: false,
            },
          ],
        },
      },
    });
  });

  it("a failed needs-human label posts no reuse note, so the next run tries again", async () => {
    const log = fresh();
    const first = forge(log);
    await reviewRound(
      setup(first, model([findAnswer([FINDING]), verdicts([{ id: "F1", bucket: "act_on", why: "x" }])], [])),
    );
    p.git("checkout", "-q", "factory/PROJ-1");
    p.git("commit", "-q", "--amend", "-m", "same patch");
    p.git("push", "-q", "-f", "origin", "factory/PROJ-1");
    const head = p.git("rev-parse", "HEAD");
    p.git("checkout", "-q", "main");
    const before = log.posts.length;
    const out = await reviewRound(
      setup(
        forge(log, {
          change: changeAt(head),
          labelFails: true,
          notes: log.posts.map((body) => ({ body, author: { name: "ram" }, at: "t" })),
        }),
        model([], []),
      ),
    );
    expect(out.kind).toBe("failed");
    expect(log.posts.length).toBe(before);
  });

  it("after 3 rounds it goes to the human; a [reviewer] line from another account is no round", async () => {
    const round = (n: number, sha: string) => ({
      body: `[reviewer] round ${n} · head ${sha} · patch-id ${"a".repeat(40)} · Act on 1 · Consider 0 · Noted 0 · Dismissed 0`,
      author: { name: "ram" },
      at: "t",
    });
    const three = [round(1, p.head1), round(2, p.head1), round(3, p.head1)];
    expect(await reviewRound(setup(forge(fresh(), { notes: three }), model([], [])))).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining("3 review rounds"),
    });
    const stranger = [{ ...round(1, p.head1), author: { name: "eve" } }, round(2, p.head1), round(3, p.head1)];
    expect(await reviewRound(setup(forge(fresh(), { notes: stranger }), model([findAnswer([])], [])))).toMatchObject({
      kind: "ok",
      value: { kind: "posted", round: 3 },
    });
  });

  it("drops a verdict on a finding of the other kind on a one-way door, so the rule pass cannot dismiss a logic finding", async () => {
    doorProject();
    const log = fresh();
    const logic = { ...FINDING, kind: "logic", axis: "spec", rule: "correctness", finding: "AC1 not met" };
    const out = await reviewRound(
      setup(
        forge(log),
        model(
          [
            findAnswer([FINDING, logic]),
            verdicts([
              { id: "F1", bucket: "act_on", why: "real" },
              { id: "F2", bucket: "dismissed", why: "the rule pass overreaches" },
            ]),
            verdicts([{ id: "F2", bucket: "act_on", why: "real" }]),
          ],
          [],
        ),
      ),
    );
    expect(out).toMatchObject({ kind: "ok", value: { counts: { act_on: 2, dismissed: 0 } } });
  });

  it("an empty change goes to the human with no model run", async () => {
    const main = p.git("rev-parse", "main");
    p.git("push", "-q", "-f", "origin", "main:factory/PROJ-1");
    const log = fresh();
    const seen: Seen[] = [];
    const out = await reviewRound(setup(forge(log, { change: changeAt(main) }), model([], seen)));
    expect(out).toMatchObject({ kind: "ok", value: { kind: "no-progress", why: "the change is empty" } });
    expect(seen).toEqual([]);
    expect(log.labels).toEqual(["needs-human"]);
    expect(log.posts).toEqual([]);
  });

  it("after 3 rounds an unchanged patch still reuses its verdict rather than refusing", async () => {
    const log = fresh();
    await reviewRound(setup(forge(log), model([findAnswer([]), verdicts([])], [])));
    const id = /patch-id ([0-9a-f]+)/.exec(log.posts.at(-1) ?? "")?.[1] ?? "";
    const round = (n: number, sha: string) => ({
      body: `[reviewer] round ${n} · head ${sha} · patch-id ${id} · Act on 0 · Consider 0 · Noted 0 · Dismissed 0`,
      author: { name: "ram" },
      at: "t",
    });
    p.git("checkout", "-q", "factory/PROJ-1");
    p.git("commit", "-q", "--amend", "-m", "same patch");
    p.git("push", "-q", "-f", "origin", "factory/PROJ-1");
    const head = p.git("rev-parse", "HEAD");
    p.git("checkout", "-q", "main");
    const notes = [round(1, p.head1), round(2, p.head1), round(3, p.head2)];
    const out = await reviewRound(setup(forge(fresh(), { change: changeAt(head), notes }), model([], [])));
    expect(out).toMatchObject({ kind: "ok", value: { kind: "reused", round: 3, actOn: 0 } });
  });

  it("refuses an unclaimed change, and a failed find posts nothing and leaves no folder", async () => {
    expect(
      await reviewRound(setup(forge(fresh(), { change: changeAt(p.head2, { labels: [] }) }), model([], []))),
    ).toMatchObject({ kind: "failed", reason: expect.stringContaining("claim it first") });
    const log = fresh();
    expect(await reviewRound(setup(forge(log), model([], [])))).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining("find pass failed"),
    });
    expect(log.posts).toEqual([]);
    expect(readdirSync(join(p.root, "runs"))).toEqual([]);
  });

  it("a thread that cannot be posted fails the round, and no summary marks it done", async () => {
    const log = fresh();
    const out = await reviewRound(
      setup(
        forge(log, { threadFails: true }),
        model([findAnswer([FINDING]), verdicts([{ id: "F1", bucket: "act_on", why: "x" }])], []),
      ),
    );
    expect(out.kind).toBe("failed");
    expect(log.posts).toEqual([]);
  });

  it("a round that failed halfway resumes from the verdict kept with its head: no model run, no thread twice", async () => {
    const log = fresh();
    const other = { ...FINDING, file: "code/docs/design/order.md", rule: "ERR2", finding: "second" };
    const first = await reviewRound(
      setup(
        forge(log, { failThread: 2 }),
        model(
          [
            findAnswer([FINDING, other]),
            verdicts([
              { id: "F1", bucket: "act_on", why: "x" },
              { id: "F2", bucket: "consider", why: "y" },
            ]),
          ],
          [],
        ),
      ),
    );
    expect(first.kind).toBe("failed");
    expect(log.posts).toEqual([]);
    expect(log.threads.map((t) => t.split(" ")[0])).toEqual(["svc/Main.java:1"]);
    const seen: Seen[] = [];
    const out = await reviewRound(setup(forge(log), model([], seen)));
    expect(out).toMatchObject({
      kind: "ok",
      value: { kind: "posted", round: 1, head: p.head2, counts: { act_on: 1, consider: 1 } },
    });
    expect(seen).toEqual([]);
    expect(log.threads.map((t) => t.split(" (")[0])).toEqual([
      "svc/Main.java:1 [reviewer] Act on F1",
      "docs/design/order.md:1 [reviewer] Consider F2",
    ]);
    expect(log.posts).toHaveLength(1);
    expect(log.posts[0]?.split("\n")[0]).toMatch(new RegExp(`^\\[reviewer\\] round 1 · head ${p.head2} · `));
  });

  it("lists a protected file in the box and labels needs-human once; a file listed before does not relabel", async () => {
    p.git("checkout", "-q", "factory/PROJ-1");
    p.write(".github/workflows/ci.yml", "on: push\n");
    p.write("package.json", JSON.stringify({ dependencies: { "left-pad": "1.0.0" } }));
    p.commitAll("ci");
    p.git("push", "-q", "origin", "factory/PROJ-1");
    const head = p.git("rev-parse", "HEAD");
    p.git("checkout", "-q", "main");
    const log = fresh();
    await reviewRound(setup(forge(log, { change: changeAt(head) }), model([findAnswer([])], [])));
    expect(log.labels).toEqual(["needs-human"]);
    const summary = log.posts.at(-1) ?? "";
    expect(summary).toContain("- Protected · .github/workflows/ci.yml");
    expect(summary).toContain("- Build · package.json");
    expect(summary).toContain("- New dependency · left-pad (package.json)");
    p.git("checkout", "-q", "factory/PROJ-1");
    p.write("svc/Main.java", "class Main { int total() { return 3; } }\n");
    p.commitAll("more");
    p.git("push", "-q", "origin", "factory/PROJ-1");
    const later = p.git("rev-parse", "HEAD");
    p.git("checkout", "-q", "main");
    const again = fresh();
    await reviewRound(
      setup(
        forge(again, {
          change: changeAt(later),
          notes: log.posts.map((body) => ({ body, author: { name: "ram" }, at: "t" })),
        }),
        model([findAnswer([])], []),
      ),
    );
    expect(again.labels).toEqual([]);
    expect(again.posts.at(-1)).toContain("- Protected · .github/workflows/ci.yml");
  });

  it("should count a protected file as fresh when only its bare path was listed in an earlier note (AC-4)", async () => {
    p.git("checkout", "-q", "factory/PROJ-1");
    p.write(".github/workflows/ci.yml", "on: push\n");
    p.commitAll("ci");
    p.git("push", "-q", "origin", "factory/PROJ-1");
    const head = p.git("rev-parse", "HEAD");
    p.git("checkout", "-q", "main");
    const first = fresh();
    await reviewRound(setup(forge(first, { change: changeAt(head) }), model([findAnswer([])], [])));
    const bare = first.posts.map((body) =>
      body.replace("- Protected · .github/workflows/ci.yml", "- .github/workflows/ci.yml"),
    );
    p.git("checkout", "-q", "factory/PROJ-1");
    p.write("svc/Main.java", "class Main { int total() { return 3; } }\n");
    p.commitAll("more");
    p.git("push", "-q", "origin", "factory/PROJ-1");
    const later = p.git("rev-parse", "HEAD");
    p.git("checkout", "-q", "main");
    const again = fresh();
    await reviewRound(
      setup(
        forge(again, {
          change: changeAt(later),
          notes: bare.map((body) => ({ body, author: { name: "ram" }, at: "t" })),
        }),
        model([findAnswer([])], []),
      ),
    );
    expect(again.labels).toEqual(["needs-human"]);
  });

  it("no line of any post starts with /: a finding cannot run a GitLab quick action", async () => {
    const log = fresh();
    const evil = { ...FINDING, finding: "x\n/approve\n/merge", fix: "\n/label ~ok" };
    await reviewRound(
      setup(forge(log), model([findAnswer([evil]), verdicts([{ id: "F1", bucket: "act_on", why: "\n/close" }])], [])),
    );
    for (const text of [...log.posts, ...log.threads.map((t) => t.slice(t.indexOf(" ") + 1))]) {
      expect(text.split("\n").some((l) => l.startsWith("/"))).toBe(false);
    }
  });
});

describe("live runs", () => {
  const ok = (names: readonly string[]) => async () => ({ kind: "ok" as const, value: names });

  it("refuses a change that already has a live writer, and a machine at its run limit; posts nothing", async () => {
    const log = fresh();
    expect(await reviewRound(setup(forge(log), model([], []), { sessions: ok(["writer-12"]) }))).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining("already has a live run: writer-12"),
    });
    expect(
      await reviewRound(setup(forge(log), model([], []), { sessions: ok(["writer-1", "writer-2"]) })),
    ).toMatchObject({ kind: "failed", reason: expect.stringContaining("run limit: 2 live runs (FACTORY_MAX_RUNS=2)") });
    expect(
      await reviewRound(
        setup(forge(log), model([], []), {
          sessions: async () => ({ kind: "failed", reason: "cannot list live runs" }),
        }),
      ),
    ).toMatchObject({ kind: "failed", reason: expect.stringContaining("cannot list live runs") });
    expect(log.posts).toEqual([]);
  });

  it("holds reviewer-<n>.pid while it runs, removes it after, and is not stopped by the pid file of a dead run", async () => {
    const runs = join(p.clone, ".claude", "runs");
    mkdirSync(runs, { recursive: true });
    writeFileSync(join(runs, "reviewer-12.pid"), "999999999");
    writeFileSync(join(runs, "writer-3.pid"), String(process.pid));
    const held: string[] = [];
    const m: Model = async (run) => {
      held.push(readFileSync(join(runs, "reviewer-12.pid"), "utf8"));
      return model([findAnswer([])], [])(run);
    };
    const out = await reviewRound(setup(forge(fresh()), m, { maxRuns: 2 }));
    expect(out).toMatchObject({ kind: "ok", value: { kind: "posted" } });
    expect(held.map((token) => token.split(":")[0])).toEqual([String(process.pid)]);
    expect(existsSync(join(runs, "reviewer-12.pid"))).toBe(false);
    expect(await reviewRound(setup(forge(fresh()), model([], []), { maxRuns: 1 }))).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining("run limit"),
    });
  });

  it("makes each run folder inside a private folder", async () => {
    const folders: string[] = [];
    const m: Model = async (run) => {
      folders.push(run.folder);
      return model([findAnswer([])], [])(run);
    };
    await reviewRound(setup(forge(fresh()), m));
    expect(folders[0]?.startsWith(join(p.root, "runs"))).toBe(true);
    expect(statSync(join(p.root, "runs")).mode & 0o777).toBe(0o700);
  });
});

describe("pass records", () => {
  it("keeps each pass's answer with the head, and a pass that failed for its budget too", async () => {
    const budget = { type: "result", is_error: true, subtype: "error_max_budget_usd", usage: { input_tokens: 7000 } };
    const failing: Model = async () => ({ kind: "failed", reason: "error_max_budget_usd", answer: budget });
    expect(await reviewRound(setup(forge(fresh()), failing))).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining("error_max_budget_usd"),
    });
    await reviewRound(setup(forge(fresh()), model([findAnswer([])], [])));
    const kept = readFileSync(join(p.root, "records", "12", p.head2, "reviewer-find.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(kept.map((l) => JSON.parse(l).usage.input_tokens)).toEqual([7000, 10]);
  });

  it("keeps the round's Act on findings with the head, for a rework run, and the Consider ones not (#171)", async () => {
    const other = { ...FINDING, id: "F2", finding: "a name could be clearer" };
    const m = model(
      [
        findAnswer([FINDING, other]),
        verdicts([
          { id: "F1", bucket: "act_on", why: "real" },
          { id: "F2", bucket: "consider", why: "judgment" },
        ]),
      ],
      [],
    );
    await reviewRound(setup(forge(fresh()), m));
    const kept = await readActOn({ recordsDir: join(p.root, "records"), change: 12, head: p.head2 });
    expect(kept).toEqual({
      kind: "ok",
      value: [
        {
          id: "F1",
          file: "svc/Main.java",
          line: FINDING.line,
          rule: FINDING.rule,
          severity: FINDING.severity,
          finding: FINDING.finding,
          fix: FINDING.fix,
        },
      ],
    });
  });

  it("posts nothing when it cannot keep the verdict and the Act on findings", async () => {
    const log = fresh();
    writeFileSync(join(p.root, "records"), "a file where the folder goes");
    const m = model([findAnswer([FINDING]), verdicts([{ id: "F1", bucket: "act_on", why: "real" }])], []);
    expect(await reviewRound(setup(forge(log), m))).toMatchObject({
      kind: "failed",
      reason: expect.stringMatching(/cannot keep .*verdict\.json/),
    });
    expect(log.threads).toEqual([]);
  });

  it("readAnswer gives back the CLI's answer on a failure, and never throws on one that is not JSON", () => {
    const failed = JSON.stringify({
      type: "result",
      is_error: true,
      subtype: "error_max_turns",
      usage: { input_tokens: 5 },
    });
    expect(readAnswer({ code: 1, stdout: `${failed}\n`, stderr: "" })).toMatchObject({
      kind: "failed",
      reason: "error_max_turns",
      answer: { usage: { input_tokens: 5 } },
      stream: `${failed}\n`,
    });
    expect(readAnswer({ code: 0, stdout: "<html>", stderr: "boom" })).toMatchObject({ kind: "failed", reason: "boom" });
  });

  it("readAnswer reads the answer from the last result event of the stream, with every event kept for the trace (#487)", () => {
    const result = {
      type: "result",
      subtype: "success",
      is_error: false,
      structured_output: { findings: [] },
      total_cost_usd: 0.2,
      usage: { input_tokens: 3, output_tokens: 4 },
    };
    const stdout = [
      { type: "system", subtype: "init" },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Read" }] } },
      result,
      { type: "system", subtype: "task_summary" },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n");
    expect(readAnswer({ code: 0, stdout: `${stdout}\n`, stderr: "" })).toEqual({
      kind: "ok",
      value: { output: { findings: [] }, answer: result, costUsd: 0.2, tokens: 7, stream: `${stdout}\n` },
    });
  });

  it("readAnswer fails on a stream with no result event, as on no answer at all", () => {
    const stdout = `${JSON.stringify({ type: "system", subtype: "init" })}\n`;
    expect(readAnswer({ code: 0, stdout, stderr: "killed" })).toMatchObject({
      kind: "failed",
      reason: "killed",
      stream: stdout,
    });
  });
});

describe("reviewRound: the approved spec (#224)", () => {
  const packText = (): string => {
    const [only] = readdirSync(join(p.root, "packs"));
    return only === undefined ? "" : readFileSync(join(p.root, "packs", only), "utf8");
  };

  it("reviews against the ticket's approved spec from the store, named by the change's factory/<ticket> branch", async () => {
    await reviewRound(setup(forge(fresh()), model([findAnswer([])], [])));
    const text = packText();
    expect(text).toContain("## 5 · Intent and acceptance criteria (the approved spec)");
    expect(text).toContain("1. SPEC-AC1: total() returns the sum.");
    expect(text).toContain("approved by ram at t");
  });

  it("names a spec edited after approval in the pack, for the reviewer to report", async () => {
    writeSpec(home(), specText().replace("SPEC-AC2: an empty order totals 0.", "SPEC-AC2: totals 1."));
    await reviewRound(setup(forge(fresh()), model([findAnswer([])], [])));
    expect(packText()).toContain("it changed after a human approved it");
  });

  it("names a spec with no approval record in the pack", async () => {
    rmSync(join(home(), "approvals"), { recursive: true, force: true });
    await reviewRound(setup(forge(fresh()), model([findAnswer([])], [])));
    expect(packText()).toContain("has no approval");
  });

  it("runs no model and posts nothing when the store has no spec for the ticket", async () => {
    rmSync(join(home(), "specs"), { recursive: true, force: true });
    const log = fresh();
    const seen: Seen[] = [];
    expect(await reviewRound(setup(forge(log), model([findAnswer([])], seen)))).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining("there is no spec for ledger/PROJ-1"),
    });
    expect(seen).toEqual([]);
    expect(log.posts).toEqual([]);
  });

  it("refuses a change that is not on factory/<ticket>: it names no spec", async () => {
    p.git("push", "-q", "origin", `${p.head2}:refs/heads/feat/y`);
    const seen: Seen[] = [];
    const change = changeAt(p.head2, { sourceBranch: "feat/y" });
    expect(await reviewRound(setup(forge(fresh(), { change }), model([findAnswer([])], seen)))).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining("not factory/<ticket>"),
    });
    expect(seen).toEqual([]);
  });

  it("refuses an approval record it cannot read, rather than reading it as no approval", async () => {
    writeFileSync(join(home(), "approvals", "ledger", "PROJ-1.json"), "not json");
    expect(await reviewRound(setup(forge(fresh()), model([findAnswer([])], [])))).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining("not valid JSON"),
    });
  });
});

describe("reviewStep", () => {
  const input = (number: number): RunInput => ({
    ticket: "PROJ-12",
    head: p.head2,
    change: {
      kind: "open",
      line: {
        kind: "open",
        number,
        branch: "factory/PROJ-1",
        fork: false,
        lastNoteAt: "",
        head: p.head2,
        draft: false,
        claimed: true,
        pipeline: { kind: "success" },
        needsHuman: false,
        stop: { kind: "none" },
        asks: 0,
        mergeable: "clean",
      },
    },
  });
  const env = () => ({ ...p.env, FACTORY_REPO: p.clone, FACTORY_HOME: home() });
  const plugins = [{ label: "rulebook", dir: RULEBOOK }];
  const none = async () => ({ kind: "ok" as const, value: [] });

  it("is unavailable without its settings, and refuses a bad one", () => {
    expect(reviewStep({ env: {}, forge: forge(fresh()), factory: "ram", project: "ledger", plugins })).toMatchObject({
      kind: "unavailable",
    });
    expect(
      reviewStep({
        env: { ...env(), FACTORY_MAX_RUNS: "0" },
        forge: forge(fresh()),
        factory: "ram",
        project: "ledger",
        plugins,
      }),
    ).toMatchObject({ kind: "unavailable", reason: expect.stringContaining("FACTORY_MAX_RUNS") });
  });

  it("gives the table the Act on count of a posted round, and fails when the head moved", async () => {
    const m = () => model([findAnswer([FINDING]), verdicts([{ id: "F1", bucket: "act_on", why: "x" }])], []);
    const step = reviewStep({
      env: env(),
      forge: forge(fresh()),
      factory: "ram",
      project: "ledger",
      plugins,
      model: m(),
      sessions: none,
    });
    expect(step.kind === "available" ? await step.run(input(12)) : step).toEqual({
      kind: "ok",
      value: {
        actOn: 1,
        lenses: { baseline: 1 },
        citesNotFound: 0,
        found: { ERR1: { act_on: 1 } },
        spend: { usd: 0.2, tokens: 20 },
        split: { finders: { baseline: { usd: 0.1, tokens: 10 } }, verify: { usd: 0.1, tokens: 10 } },
        runs: [
          { part: "baseline", cli: "claude", asked: expect.any(String) },
          { part: "verify", cli: "claude", asked: expect.any(String) },
        ],
      },
    });
    const movedStep = reviewStep({
      env: env(),
      forge: forge(fresh(), { moveTo: "f".repeat(40) }),
      factory: "ram",
      project: "ledger",
      plugins,
      model: m(),
      sessions: none,
    });
    expect(movedStep.kind === "available" ? await movedStep.run(input(12)) : movedStep).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining("the head moved"),
    });
  });

  it("marks a round it did not post as unposted, so the table does not count it (#1004)", async () => {
    const f = forge(fresh());
    const stepOn = (m: Model) =>
      reviewStep({ env: env(), forge: f, factory: "ram", project: "ledger", plugins, model: m, sessions: none });
    const posted = stepOn(model([findAnswer([FINDING]), verdicts([{ id: "F1", bucket: "act_on", why: "x" }])], []));
    const first = posted.kind === "available" ? await posted.run(input(12)) : posted;
    expect(first.kind === "ok" ? first.value.unposted : "failed").toBeUndefined();
    const again = stepOn(model([], []));
    expect(again.kind === "available" ? await again.run(input(12)) : again).toMatchObject({
      kind: "ok",
      value: { actOn: 1, unposted: true },
    });
  });

  it("marks a reused verdict as unposted too (#1004)", async () => {
    const log = fresh();
    await reviewRound(setup(forge(log), model([findAnswer([]), verdicts([])], [])));
    p.git("checkout", "-q", "factory/PROJ-1");
    p.git("commit", "-q", "--amend", "-m", "same patch");
    p.git("push", "-q", "-f", "origin", "factory/PROJ-1");
    const head = p.git("rev-parse", "HEAD");
    p.git("checkout", "-q", "main");
    const notes = log.posts.map((body) => ({ body, author: { name: "ram" }, at: "t" }));
    const f = forge(fresh(), { change: changeAt(head), notes });
    const step = reviewStep({
      env: env(),
      forge: f,
      factory: "ram",
      project: "ledger",
      plugins,
      model: model([], []),
      sessions: none,
    });
    expect(step.kind === "available" ? await step.run(input(12)) : step).toMatchObject({
      kind: "ok",
      value: { actOn: 0, unposted: true },
    });
  });

  it("a round whose pass fails still gives what every pass spent, the failed one's too (#131)", async () => {
    const found = model([findAnswer([FINDING])], []);
    let calls = 0;
    const failing: Model = async (run) => {
      calls += 1;
      return calls === 1
        ? found(run)
        : {
            kind: "failed",
            reason: "error_max_budget_usd",
            answer: { subtype: "error_max_budget_usd", total_cost_usd: 0.7, usage: { output_tokens: 30 } },
          };
    };
    const step = reviewStep({
      env: env(),
      forge: forge(fresh()),
      factory: "ram",
      project: "ledger",
      plugins,
      model: failing,
      sessions: none,
    });
    expect(step.kind === "available" ? await step.run(input(12)) : step).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining("pass failed"),
      spend: { usd: expect.closeTo(0.8, 9), tokens: 40 },
      split: { finders: { baseline: { usd: 0.1, tokens: 10 } }, verify: { usd: 0.7, tokens: 30 } },
      end: "unknown",
    });
  });

  it("carries the usage limit of a pass the provider refused, so the round parks; another failure carries none (#708)", async () => {
    const limit = { kind: "limited", until: "2026-11-17T14:00:00Z", said: "Usage limit reached" } as const;
    const found = model([findAnswer([FINDING])], []);
    const second = (failed: Extract<ModelResult, { kind: "failed" }>): Model => {
      let calls = 0;
      return async (run) => {
        calls += 1;
        return calls === 1 ? found(run) : failed;
      };
    };
    const round = (m: Model) =>
      reviewStep({
        env: env(),
        forge: forge(fresh()),
        factory: "ram",
        project: "ledger",
        plugins,
        model: m,
        sessions: none,
      });
    const limited = round(second({ kind: "failed", reason: "Usage limit reached", answer: {}, limit }));
    expect(limited.kind === "available" ? await limited.run(input(12)) : limited).toMatchObject({
      kind: "failed",
      limit,
    });
    const other = round(second({ kind: "failed", reason: "stopped", answer: undefined, end: "timed_out" }));
    expect(other.kind === "available" ? await other.run(input(12)) : other).not.toHaveProperty("limit");
  });

  it("keeps the first limit a pass was refused with, though a later finder failed another way", async () => {
    mkdirSync(join(home(), "projects"), { recursive: true });
    const lens = (name: string) => ({ name, rubric: { plugin: "rulebook", skill: "code", reference: name } });
    writeFileSync(
      join(home(), "projects", "ledger.json"),
      JSON.stringify({ review: { lenses: [lens("errors"), lens("smells")] }, lanes: { oneWayDoor: ["svc/**"] } }),
    );
    const limit = { kind: "limited", until: "2026-11-17T14:00:00Z", said: "Usage limit reached" } as const;
    let calls = 0;
    const refusedThenStopped: Model = async () => {
      calls += 1;
      return calls === 1
        ? { kind: "failed", reason: "Usage limit reached", answer: {}, limit }
        : { kind: "failed", reason: "stopped", answer: undefined, end: "timed_out" };
    };
    const step = reviewStep({
      env: env(),
      forge: forge(fresh()),
      factory: "ram",
      project: "ledger",
      plugins,
      model: refusedThenStopped,
      sessions: none,
    });
    const out = step.kind === "available" ? await step.run(input(12)) : step;
    expect(calls).toBeGreaterThan(1);
    expect(out).toMatchObject({ kind: "failed", limit });
  });

  it("names a failed round's end by its first failed model run, and none when no model run failed", async () => {
    const found = model([findAnswer([FINDING])], []);
    let calls = 0;
    const stopped: Model = async (run) => {
      calls += 1;
      return calls === 1
        ? found(run)
        : { kind: "failed", reason: "stopped at its limit", answer: undefined, end: "timed_out" };
    };
    const step = reviewStep({
      env: env(),
      forge: forge(fresh()),
      factory: "ram",
      project: "ledger",
      plugins,
      model: stopped,
      sessions: none,
    });
    expect(step.kind === "available" ? await step.run(input(12)) : step).toMatchObject({ end: "timed_out" });
    const m = model([findAnswer([FINDING]), verdicts([{ id: "F1", bucket: "act_on", why: "x" }])], []);
    const moved = reviewStep({
      env: env(),
      forge: forge(fresh(), { moveTo: "f".repeat(40) }),
      factory: "ram",
      project: "ledger",
      plugins,
      model: m,
      sessions: none,
    });
    const ran = moved.kind === "available" ? await moved.run(input(12)) : moved;
    expect(ran).toMatchObject({ kind: "failed" });
    expect(ran).not.toHaveProperty("end");
  });
});

describe("the review step keeps each pass's stream as its trace (#487)", () => {
  const token = fakeToken("claude-oauth");
  const streaming =
    (m: Model): Model =>
    async (run) => {
      const ran = await m(run);
      const stream = `${JSON.stringify({ type: "assistant", text: `read ${token}` })}\n${JSON.stringify({ type: "result" })}\n`;
      return ran.kind === "ok" ? { kind: "ok", value: { ...ran.value, stream } } : { ...ran, stream };
    };
  const dir = () => join(home(), "runs", "ledger", "PROJ-12");
  const env = () => ({ ...p.env, FACTORY_REPO: p.clone, FACTORY_HOME: home() });
  const plugins = [{ label: "rulebook", dir: RULEBOOK }];
  const none = async () => ({ kind: "ok" as const, value: [] });
  const input = (): RunInput => ({
    ticket: "PROJ-12",
    head: p.head2,
    change: {
      kind: "open",
      line: {
        kind: "open",
        number: 12,
        branch: "factory/PROJ-12",
        fork: false,
        lastNoteAt: "",
        head: p.head2,
        draft: true,
        claimed: true,
        pipeline: { kind: "none" },
        needsHuman: false,
        stop: { kind: "none" },
        asks: 0,
        mergeable: "clean",
      },
    },
  });

  it("names a trace per pass, a finder's by its lens and the verify pass's, each scrubbed, in the ticket's folder", async () => {
    const m = model([findAnswer([FINDING]), verdicts([{ id: "F1", bucket: "act_on", why: "x" }])], []);
    const step = reviewStep({
      env: env(),
      forge: forge(fresh()),
      factory: "ram",
      project: "ledger",
      plugins,
      model: streaming(m),
      sessions: none,
    });
    const out = step.kind === "available" ? await step.run(input()) : step;
    const traces = out.kind === "ok" ? (out.value.traces ?? []) : [];
    expect(traces).toEqual([
      expect.stringMatching(/^finder-baseline-.*\.jsonl$/),
      expect.stringMatching(/^verify-.*\.jsonl$/),
    ]);
    expect(readdirSync(dir()).toSorted()).toEqual([...traces].toSorted());
    const text = readFileSync(join(dir(), traces[0] ?? ""), "utf8");
    expect(text).toContain("read [scrubbed]");
    expect(text).not.toContain(token);
  });

  it("names both verify passes of a one-way door, rule and logic, apart, even when they end in the same millisecond", async () => {
    doorProject();
    const logic = { ...FINDING, kind: "logic", axis: "spec", rule: "correctness", finding: "AC1 not met", line: 2 };
    const m = model([findAnswer([FINDING, logic]), verdicts([]), verdicts([])], []);
    const now = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const step = reviewStep({
        env: env(),
        forge: forge(fresh()),
        factory: "ram",
        project: "ledger",
        plugins,
        model: streaming(m),
        sessions: none,
      });
      const out = step.kind === "available" ? await step.run(input()) : step;
      const traces = out.kind === "ok" ? (out.value.traces ?? []) : [];
      expect(traces.filter((t) => t.startsWith("verify-"))).toHaveLength(2);
      expect(new Set(traces).size).toBe(3);
    } finally {
      Date.now = now;
    }
  });

  it("names each run's part, CLI, asked model and the version and model its init event reported", async () => {
    doorProject();
    const logic = { ...FINDING, kind: "logic", axis: "spec", rule: "correctness", finding: "AC1 not met", line: 2 };
    const m = model([findAnswer([FINDING, logic]), verdicts([]), verdicts([])], []);
    const asked: string[] = [];
    const reporting: Model = async (run) => {
      asked.push(run.model);
      const ran = await m(run);
      const init = { type: "system", subtype: "init", model: `${run.model}-ran`, claude_code_version: "9.9.9" };
      const stream = `${JSON.stringify(init)}\n`;
      return ran.kind === "ok" ? { kind: "ok", value: { ...ran.value, stream } } : { ...ran, stream };
    };
    const step = reviewStep({
      env: env(),
      forge: forge(fresh()),
      factory: "ram",
      project: "ledger",
      plugins,
      model: reporting,
      sessions: none,
    });
    expect(step).toMatchObject({
      named: {
        cli: "claude",
        asks: { find: REVIEW_MODELS.find, rule: REVIEW_MODELS.rule, logic: REVIEW_MODELS.logic },
      },
    });
    const out = step.kind === "available" ? await step.run(input()) : step;
    const named = (part: string, id: string) => ({
      part,
      cli: "claude",
      asked: id,
      version: "9.9.9",
      model: `${id}-ran`,
    });
    expect(asked).toHaveLength(3);
    const [find = "", first = "", second = ""] = asked;
    expect(out).toMatchObject({
      kind: "ok",
      value: { runs: [named("baseline", find), named("verify", first), named("verify", second)] },
    });
    expect(new Set(asked.slice(1))).toEqual(new Set([REVIEW_MODELS.rule, REVIEW_MODELS.logic]));
  });

  it("names a failed pass's run beside the spend it gives back, with no version or model it did not report", async () => {
    const found = model([findAnswer([FINDING])], []);
    let calls = 0;
    const failing: Model = async (run) => {
      calls += 1;
      return calls === 1 ? found(run) : { kind: "failed", reason: "error_max_budget_usd", answer: undefined };
    };
    const step = reviewStep({
      env: env(),
      forge: forge(fresh()),
      factory: "ram",
      project: "ledger",
      plugins,
      model: failing,
      sessions: none,
    });
    const out = step.kind === "available" ? await step.run(input()) : step;
    expect(out).toMatchObject({
      kind: "failed",
      runs: [
        { part: "baseline", cli: "claude", asked: expect.any(String) },
        { part: "verify", cli: "claude", asked: expect.any(String) },
      ],
    });
    expect(JSON.stringify(out)).not.toContain('"version"');
  });

  it("a round whose pass fails still names the traces it kept, the failed pass's too", async () => {
    const found = model([findAnswer([FINDING])], []);
    let calls = 0;
    const failing: Model = async (run) => {
      calls += 1;
      return calls === 1
        ? found(run)
        : { kind: "failed", reason: "error_max_budget_usd", answer: { total_cost_usd: 0.7 } };
    };
    const step = reviewStep({
      env: env(),
      forge: forge(fresh()),
      factory: "ram",
      project: "ledger",
      plugins,
      model: streaming(failing),
      sessions: none,
    });
    const out = step.kind === "available" ? await step.run(input()) : step;
    expect(out).toMatchObject({
      kind: "failed",
      traces: [expect.stringMatching(/^finder-/), expect.stringMatching(/^verify-/)],
    });
  });

  it("keeps no trace from a model that streams nothing", async () => {
    const m = model([findAnswer([]), verdicts([])], []);
    const step = reviewStep({
      env: env(),
      forge: forge(fresh()),
      factory: "ram",
      project: "ledger",
      plugins,
      model: m,
      sessions: none,
    });
    const out = step.kind === "available" ? await step.run(input()) : step;
    expect(out).toMatchObject({ kind: "ok" });
    expect(out.kind === "ok" ? out.value : out).not.toHaveProperty("traces");
    expect(existsSync(dir())).toBe(false);
  });
});

describe("one finder per lens (#237)", () => {
  function lenses(oneWayDoor: readonly string[] = []): void {
    mkdirSync(join(home(), "projects"), { recursive: true });
    const lens = (name: string, reference: string) => ({
      name,
      rubric: { plugin: "rulebook", skill: "code", reference },
    });
    writeFileSync(
      join(home(), "projects", "ledger.json"),
      JSON.stringify({
        review: {
          lenses: [
            lens("errors", "errors"),
            lens("smells", "smells"),
            { name: "api", rubric: { file: "docs/review/api.md" } },
            lens("late", "errors"),
          ],
        },
        lanes: { oneWayDoor },
      }),
    );
  }

  const lensOf = (run: ModelRun): string =>
    /## 8 · This finder's lens: (\S+)/.exec(readFileSync(join(run.folder, "pack.md"), "utf8"))?.[1] ?? "baseline";

  type Ran = { readonly lens: string; readonly model: string; readonly pack: string; readonly findings: string };

  function allActOn(findings: string): unknown {
    const ids: readonly { readonly id: string }[] = JSON.parse(findings);
    return verdicts(ids.map((f) => ({ id: f.id, bucket: "act_on", why: "real" })));
  }

  function byLens(found: Readonly<Record<string, readonly unknown[]>>, ran: Ran[]): Model {
    return async (run): Promise<ModelResult> => {
      const path = join(run.folder, "findings.json");
      const findings = existsSync(path) ? readFileSync(path, "utf8") : "";
      const lens = findings === "" ? lensOf(run) : "verify";
      ran.push({ lens, model: run.model, pack: readFileSync(join(run.folder, "pack.md"), "utf8"), findings });
      const output = findings === "" ? findAnswer(found[lens] ?? []) : allActOn(findings);
      return { kind: "ok", value: { output, answer: { usage: { input_tokens: 10 } }, costUsd: 0.1, tokens: 10 } };
    };
  }

  function apiRubric(): void {
    p.write("docs/review/api.md", "API-RUBRIC\n");
    p.commitAll("api rubric");
    p.git("push", "-q", "origin", "main");
  }

  it("runs one lens below the one-way door, the first in the settings' order, on the finder's model", async () => {
    lenses();
    apiRubric();
    const ran: Ran[] = [];
    const out = await reviewRound(setup(forge(fresh()), byLens({ errors: [FINDING] }, ran)));
    expect(out).toMatchObject({ kind: "ok", value: { kind: "posted", lenses: { errors: 1 } } });
    expect(ran.filter((r) => r.lens !== "verify").map((r) => [r.lens, r.model])).toEqual([["errors", "sonnet"]]);
    expect(ran.filter((r) => r.lens === "verify").map((r) => r.model)).toEqual(["opus"]);
  });

  it("runs each lens of a one-way door in its own run with its own rubric", async () => {
    lenses(["svc/**"]);
    apiRubric();
    const ran: Ran[] = [];
    await reviewRound(setup(forge(fresh()), byLens({}, ran)));
    const finders = ran.filter((r) => r.lens !== "verify");
    expect(finders.find((r) => r.lens === "api")?.pack).toContain("API-RUBRIC");
    expect(finders.find((r) => r.lens === "errors")?.pack).not.toContain("API-RUBRIC");
  });

  it("AC-9 copies a project lens's skill into its finder's folder only, and pastes its SKILL.md in section 8", async () => {
    const team = join(p.root, "team-plugin");
    mkdirSync(join(team, "skills", "security", "references"), { recursive: true });
    writeFileSync(join(team, "skills", "security", "SKILL.md"), "SECURITY-SKILL\n");
    writeFileSync(join(team, "skills", "security", "references", "auth.md"), "AUTH-REFERENCE\n");
    mkdirSync(join(home(), "projects"), { recursive: true });
    writeFileSync(
      join(home(), "projects", "ledger.json"),
      JSON.stringify({ review: { lenses: [{ name: "sec", rubric: { plugin: "team", skill: "security" } }] } }),
    );
    const copied: [string, boolean][] = [];
    const ran: Ran[] = [];
    const base = byLens({}, ran);
    const watch: Model = async (run) => {
      copied.push([lensOf(run), existsSync(join(run.folder, "skills", "security", "references", "auth.md"))]);
      return base(run);
    };
    const plugins = [
      { label: "rulebook", dir: RULEBOOK },
      { label: "team", dir: team },
    ];
    await reviewRound(setup(forge(fresh()), watch, { plugins }));
    expect(copied.filter(([lens]) => lens === "sec").map(([, has]) => has)).toEqual([true]);
    expect(copied.filter(([lens]) => lens !== "sec").every(([, has]) => !has)).toBe(true);
    const sec = ran.find((r) => r.lens === "sec")?.pack ?? "";
    expect(sec).toContain("SECURITY-SKILL");
    expect(sec).not.toContain("AUTH-REFERENCE");
  });

  it("runs every lens on the strongest model for a one-way door, and one lens for a tiny change", async () => {
    lenses(["svc/**"]);
    apiRubric();
    const door: Ran[] = [];
    await reviewRound(setup(forge(fresh()), byLens({}, door)));
    const doorFinders = door.filter((r) => r.lens !== "verify");
    expect(doorFinders.map((r) => r.lens).toSorted()).toEqual(["api", "errors", "late", "smells"]);
    expect(doorFinders.every((r) => r.model === "opus")).toBe(true);

    lenses();
    approveSpec(home(), specText().replace(laneSections("feature"), laneSections("tiny")));
    const tiny: Ran[] = [];
    await reviewRound(setup(forge(fresh()), byLens({}, tiny), { recordsDir: join(p.root, "records-tiny") }));
    expect(tiny.filter((r) => r.lens !== "verify").map((r) => [r.lens, r.model])).toEqual([["errors", "sonnet"]]);
  });

  it("posts one finding when two lenses report the same file:line and rule, keeping the stronger grade", async () => {
    lenses(["svc/**"]);
    apiRubric();
    const log = fresh();
    const ran: Ran[] = [];
    const cited = { ...FINDING, grade: "cited", finding: "cited one" };
    const walked = { ...FINDING, grade: "walked", finding: "walked one" };
    const other = { ...FINDING, line: 2, rule: "ERR2", finding: "only smells" };
    const out = await reviewRound(setup(forge(log), byLens({ errors: [cited], smells: [walked, other] }, ran)));
    const verified = JSON.parse(ran.find((r) => r.lens === "verify")?.findings ?? "[]");
    expect(
      verified.map((f: { lens: string; lenses: string[]; finding: string }) => [f.lens, f.lenses, f.finding]),
    ).toEqual([
      ["smells", ["errors", "smells"], "walked one"],
      ["smells", ["smells"], "only smells"],
    ]);
    expect(log.threads).toHaveLength(2);
    expect(out).toMatchObject({ kind: "ok", value: { lenses: { errors: 0, smells: 1, api: 0, late: 0 } } });
    expect(log.posts.at(-1)).toContain("- Unique findings per lens: errors 0 · smells 1 · api 0 · late 0");
    const kept = readFileSync(join(p.root, "records", "12", p.head2, "reviewer-lenses.jsonl"), "utf8");
    expect(JSON.parse(kept)).toEqual({
      lane: "feature",
      strongest: true,
      unique: { errors: 0, smells: 1, api: 0, late: 0 },
    });
  });

  it("runs at most review.maxFinders finders at once; the round is one run with that many model runs", async () => {
    lenses(["svc/**"]);
    apiRubric();
    let now = 0;
    let most = 0;
    const ran: Ran[] = [];
    const inner = byLens({}, ran);
    const twoInFlight = async (): Promise<void> => {
      const until = Date.now() + 2_000;
      for (;;) {
        if (now >= 2 || Date.now() >= until) {
          return;
        }
        await new Promise((r) => setTimeout(r, 1));
      }
    };
    const counted: Model = async (run) => {
      if (run.part?.kind !== "finder") {
        return inner(run);
      }
      now += 1;
      most = Math.max(most, now);
      await twoInFlight();
      const out = await inner(run);
      now -= 1;
      return out;
    };
    await reviewRound(setup(forge(fresh()), counted, { maxFinders: 2 }));
    expect(ran.filter((r) => r.lens !== "verify")).toHaveLength(4);
    expect(most).toBe(2);
  });

  it("names each model run's part, each finder's lens and the verify pass, so its spend is split (#337)", async () => {
    lenses(["svc/**"]);
    apiRubric();
    const parts: (RoundPart | undefined)[] = [];
    const inner = byLens({ errors: [FINDING] }, []);
    const tagged: Model = async (run) => {
      parts.push(run.part);
      return inner(run);
    };
    await reviewRound(setup(forge(fresh()), tagged));
    const lensOfPart = (x: RoundPart | undefined): readonly string[] => (x?.kind === "finder" ? [x.lens] : []);
    expect(parts.flatMap(lensOfPart).toSorted()).toEqual(["api", "errors", "late", "smells"]);
    const verify = parts.filter((x) => x?.kind === "verify pass");
    expect(verify.length).toBeGreaterThan(0);
    expect(parts).toHaveLength(4 + verify.length);
  });

  it("puts a round's worst case at every finder and both verify passes at the per-run cap", () => {
    expect(worstCase(3, "0.50")).toBe(2.5);
    expect(worstCase(1, "")).toBe("unbounded");
  });

  it("refuses the round when a picked lens's rubric cannot be read, and runs no finder", async () => {
    lenses(["svc/**"]);
    const ran: Ran[] = [];
    const out = await reviewRound(setup(forge(fresh()), byLens({}, ran)));
    expect(out).toMatchObject({ kind: "failed", reason: expect.stringContaining("the rubric of the lens api") });
    expect(ran).toEqual([]);
  });
});
