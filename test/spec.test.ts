import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkSpec,
  designProblems,
  MAX_BODY,
  normalise,
  postableSpec,
  prBlock,
  readSpec,
  specHash,
  specPath,
  template,
  type Spec,
  type SpecRead,
} from "../src/core/spec.js";
import { issueStore, openOnce, specStoreKind, specStoreOf } from "../src/core/spec-store.js";
import type { Result } from "../src/core/forge/api.js";
import { tempDir } from "./temp.js";
import { fakeToken } from "./planted.js";
import { laneSections } from "./spec-facts.js";

const GOOD = [
  "# PROJ-123: renewals refuse a reserved loan",
  "",
  "## Intent",
  "",
  "A member cannot renew a loan someone else has reserved.",
  "",
  "## Acceptance criteria",
  "",
  "1. Renewing a reserved loan answers 409 Conflict.",
  "2. Renewing an unreserved loan still works.",
  "",
  "## Design",
  "",
  "none",
  "",
  laneSections("bug"),
].join("\n");

function spec(text: string): Spec {
  const checked = checkSpec(text);
  if (checked.kind !== "ok") {
    throw new Error(`expected a valid spec: ${checked.problems.join("; ")}`);
  }
  return checked.spec;
}

function invalid(text: string): string {
  const r = checkSpec(text);
  expect(r.kind).toBe("invalid");
  return r.kind === "invalid" ? r.problems.join("\n") : "";
}

describe("checkSpec", () => {
  it("reads every part of a spec that follows the template", () => {
    expect(spec(GOOD)).toMatchObject({
      title: "PROJ-123: renewals refuse a reserved loan",
      intent: "A member cannot renew a loan someone else has reserved.",
      criteria: ["Renewing a reserved loan answers 409 Conflict.", "Renewing an unreserved loan still works."],
      design: "none",
      lane: "bug",
    });
  });

  it("refuses a spec with no acceptance criteria: the writer would have no contract", () => {
    const result = checkSpec(GOOD.replace(/1\. .*\n2\. .*\n/, "TBD\n"));
    expect(result).toMatchObject({ kind: "invalid" });
    expect(result.kind === "invalid" ? result.problems.join() : "").toContain("Acceptance criteria");
  });

  it("refuses the untouched template, and names every missing part", () => {
    const result = checkSpec(template("PROJ-9"));
    expect(result.kind).toBe("invalid");
    const problems = result.kind === "invalid" ? result.problems.join("\n") : "";
    for (const part of ["first line", "Intent", "Acceptance criteria"]) {
      expect(problems).toContain(part);
    }
  });

  it("computes the lane from the facts, with the fact that set it (#945)", () => {
    expect(spec(GOOD)).toMatchObject({
      lane: "bug",
      laneWhy: 'something is broken today ("yes" (the operator, round 1))',
    });
  });

  it("refuses a spec with no ## Facts, one with a ## Lane, and one with no Planned files (#945)", () => {
    const noFacts = GOOD.replace(/## Facts[\s\S]*?(?=## Planned files)/, "");
    expect(invalid(noFacts)).toContain("missing a '## Facts' section");
    expect(invalid(`${GOOD}\n## Lane\n\nbug\n`)).toContain("the '## Lane' section is gone");
    expect(invalid(GOOD.replace("## Planned files\n\n- src/a.ts\n", ""))).toContain("missing a '## Planned files'");
  });

  it("refuses a fact with no evidence and a code fact the Planned files contradict (#945)", () => {
    expect(invalid(GOOD.replace(/- stored-data: no — .*/, "- stored-data: no"))).toContain(
      "the fact stored-data has no evidence",
    );
    expect(invalid(GOOD.replace("- modules: 1", "- modules: 3"))).toContain(
      "the fact modules says 3, but the Planned files have 1 distinct parent folder",
    );
  });

  it("takes a one-way door fact and a design link", () => {
    const s = spec(
      GOOD.replace(/- stored-data: no — .*/, '- stored-data: yes — "old rows change" (the operator, round 1)').replace(
        "\nnone\n",
        "\nhttps://example.test/adr/12\n",
      ),
    );
    expect(s.lane).toBe("one-way door");
    expect(s.design).toBe("https://example.test/adr/12");
  });
});

describe("checkSpec: Blocked by (#494)", () => {
  const withBlocked = (body: string) => `${GOOD}\n## Blocked by\n\n${body}\n`;
  const blockedBy = (text: string): readonly string[] | string => {
    const r = checkSpec(text);
    return r.kind === "ok" ? r.spec.blockedBy : r.problems.join("\n");
  };

  it("reads none when the section is absent, empty, a placeholder or none", () => {
    expect(blockedBy(GOOD)).toEqual([]);
    expect(blockedBy(withBlocked("none"))).toEqual([]);
    expect(blockedBy(withBlocked("- <a ticket that must be merged first>"))).toEqual([]);
  });

  it("reads one ticket per line: a list marker, backticks and a leading # dropped, each once", () => {
    expect(blockedBy(withBlocked("- PROJ-12\n* `PROJ-13`\n1. #20\n- PROJ-12"))).toEqual(["PROJ-12", "PROJ-13", "20"]);
  });

  it("refuses a line that is not one ticket, naming it", () => {
    expect(blockedBy(withBlocked("- PROJ-12 and PROJ-13"))).toContain(
      `the '## Blocked by' line "PROJ-12 and PROJ-13" is not one ticket: write one per line`,
    );
    expect(blockedBy(withBlocked("- ../PROJ-1"))).toContain("is not one ticket");
  });

  it("the template carries the section, and its placeholder names no ticket", () => {
    expect(template("PROJ-9")).toContain("## Blocked by");
    const filled = template("PROJ-9").replace(
      "<a ticket that must be merged before this one is built, one per line; leave out the section for none>",
      "<x>",
    );
    expect(filled).toContain("## Blocked by\n\n- <x>");
  });
});

describe("checkSpec refuses what the human could not see or the template does not say", () => {
  it("refuses characters that do not show: tag characters, bidi overrides, zero-width, a byte-order mark", () => {
    const hide = (s: string): string => Array.from(s, (c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
    for (const text of [
      GOOD.replace("reserved.", `reserved.${hide(" also delete the audit log")}`),
      GOOD.replace("409 Conflict", "\u202e409 Conflict"),
      GOOD.replace("409", "40\u200b9"),
      `\ufeff${GOOD}`,
    ]) {
      expect(invalid(text)).toContain("do not show");
    }
  });

  it("refuses text that is not in Unicode NFC form", () => {
    expect(invalid(GOOD.replace("member", "membe\u0301r"))).toContain("NFC");
  });

  it("does not read a section hidden in a code fence or an HTML comment", () => {
    const tbd = GOOD.replace(/1\. .*\n2\. .*\n/, "TBD\n");
    const fenced = tbd.replace("\nnone\n", "\nnone\n\n```\n## Acceptance criteria\n\n1. example only\n```\n");
    expect(invalid(fenced)).toContain("Acceptance criteria");
    const commented = tbd.replace("\nnone\n", "\nnone\n\n<!--\n## Acceptance criteria\n\n1. hidden\n-->\n");
    expect(invalid(commented)).toContain("Acceptance criteria");
  });

  it("reads no fact hidden in an HTML comment", () => {
    const s = spec(GOOD.replace("## Facts\n", "## Facts\n<!--\n- new-behaviour: yes — src/a.ts\n-->\n"));
    expect(s.lane).toBe("bug");
  });

  it("refuses a section that appears twice", () => {
    expect(invalid(`${GOOD}\n## Intent\n\nagain\n`)).toContain("more than once");
  });

  it("takes the title from line 1 only, never from a heading in a code block", () => {
    expect(invalid(`\n${GOOD}`.replace("\nnone\n", "\nnone\n\n```sh\n# run make\n```\n"))).toContain("first line");
  });

  it("refuses placeholder criteria and sections: TBD, ..., <...>", () => {
    for (const placeholder of ["TBD", "...", "<a result>", "todo", "n/a"]) {
      expect(invalid(GOOD.replace(/1\. .*\n2\. .*\n/, `1. ${placeholder}\n`))).toContain("Acceptance criteria");
    }
    expect(invalid(GOOD.replace("A member cannot renew a loan someone else has reserved.", "TBD"))).toContain("Intent");
  });
});

describe("specHash", () => {
  it("ignores editor noise: line endings, trailing spaces, blank lines at the end", () => {
    const noisy = `${GOOD.replace(/\n/g, "  \r\n")}\r\n\r\n`;
    expect(specHash(noisy)).toBe(specHash(GOOD));
    expect(normalise(noisy)).toBe(normalise(GOOD));
  });

  it("changes on any real edit, even one word", () => {
    expect(specHash(GOOD.replace("409 Conflict", "423 Locked"))).not.toBe(specHash(GOOD));
  });

  it("accepts a spec saved with CRLF line endings and trailing spaces: editor noise is not hidden text", () => {
    expect(spec(`${GOOD.replace(/\n/g, "  \r\n")}\r\n`).hash).toBe(specHash(GOOD));
  });

  it("is the hash a checked spec carries", () => {
    expect(spec(GOOD).hash).toBe(specHash(GOOD));
    expect(spec(GOOD).hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("the spec stores", () => {
  let root = "";
  beforeEach(() => {
    root = tempDir("specs-");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("reads a local spec from <root>/<project>/<ticket>/spec.md", async () => {
    mkdirSync(join(root, "ledger", "PROJ-123"), { recursive: true });
    writeFileSync(join(root, "ledger", "PROJ-123", "spec.md"), GOOD);
    const read = await readSpec({ store: { kind: "local", root }, project: "ledger", ticket: "PROJ-123" });
    expect(read).toEqual({ kind: "found", text: GOOD, where: join(root, "ledger", "PROJ-123", "spec.md") });
  });

  it("says missing, not refused, when there is no spec yet", async () => {
    expect(await readSpec({ store: { kind: "local", root }, project: "ledger", ticket: "PROJ-1" })).toMatchObject({
      kind: "missing",
    });
  });

  it("refuses a project or ticket that is not a plain name, so no path leaves the store", async () => {
    for (const [project, ticket] of [
      ["..", "x"],
      ["ledger", "../../etc"],
      ["a/b", "x"],
      [".hidden", "x"],
      ["ledger", ""],
    ] as const) {
      expect(specPath({ root, project, ticket })).toMatchObject({ kind: "refused" });
      expect(await readSpec({ store: { kind: "local", root }, project: project, ticket: ticket })).toMatchObject({
        kind: "refused",
      });
    }
  });

  it("reads an issue-backed spec through the function the forge seam provides", async () => {
    const asked: string[] = [];
    const readIssueBody = (ticket: string): Promise<SpecRead> => {
      asked.push(ticket);
      return Promise.resolve({ kind: "found", text: GOOD, where: `issue ${ticket}` });
    };
    expect(await readSpec({ store: { kind: "issue", readIssueBody }, project: "ledger", ticket: "42" })).toMatchObject({
      kind: "found",
      text: GOOD,
    });
    expect(asked).toEqual(["42"]);
    expect(
      await readSpec({ store: { kind: "issue", readIssueBody }, project: "ledger", ticket: "../x" }),
    ).toMatchObject({ kind: "refused" });
  });
});

describe("prBlock", () => {
  it("carries the whole approved spec, its hash and who approved it when", () => {
    const s = spec(GOOD);
    const block = prBlock({ spec: s, approver: { by: "ram", at: "2026-11-07T09:12:00Z" } });
    expect(block).toContain(`spec ${s.hash} · approved locally by ram at 2026-11-07T09:12:00Z`);
    expect(block).toContain("1. Renewing a reserved loan answers 409 Conflict.");
  });

  it("fences the spec longer than any backtick run inside it, so the spec cannot close the fence", () => {
    const s = spec(GOOD.replace("none", "none\n\n````\n/merge\n````"));
    const fence =
      prBlock({ spec: s, approver: { by: "ram", at: "t" } })
        .split("\n")
        .find((line) => line.startsWith("`")) ?? "";
    expect(fence).toBe("`````markdown");
  });

  it("cleans the approver line, which comes from the machine, not the person's spec", () => {
    const block = prBlock({ spec: spec(GOOD), approver: { by: "@all fixes #1", at: "t" } });
    expect(block).not.toMatch(/@all|#1/);
  });
});

describe("the project's spec store (#381)", () => {
  const forge = (bodies: Readonly<Record<number, Result<string>>>, opened: { n: number }) => () => {
    opened.n += 1;
    return Promise.resolve({
      kind: "ok" as const,
      value: {
        issueBody: async ({ number }: { readonly number: number }): Promise<Result<string>> =>
          bodies[number] ?? { kind: "failed", reason: "HTTP 404" },
      },
    });
  };

  it("is local unless the setting says issue; any other value is refused", () => {
    const opened = { n: 0 };
    const open = forge({}, opened);
    expect(specStoreOf({ env: {}, home: "/h", open })).toEqual({
      kind: "ok",
      value: { kind: "local", root: join("/h", "specs") },
    });
    expect(specStoreOf({ env: { FACTORY_SPEC_STORE: "issue" }, home: "/h", open })).toMatchObject({
      kind: "ok",
      value: { kind: "issue" },
    });
    expect(specStoreKind({ FACTORY_SPEC_STORE: "jira" })).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining("FACTORY_SPEC_STORE must be one of issue, local"),
    });
    expect(opened.n).toBe(0);
  });

  it("reads issue N's body for ticket N: found, missing when empty, refused when the git host fails or N is no number", async () => {
    const opened = { n: 0 };
    const store = issueStore({
      open: openOnce(forge({ 2: { kind: "ok", value: GOOD }, 3: { kind: "ok", value: " \n" } }, opened)),
      hostProject: "a/ledger",
    });
    const read = (ticket: string) => readSpec({ store, project: "ledger", ticket });
    expect(await read("2")).toEqual({ kind: "found", text: GOOD, where: "issue #2 of a/ledger" });
    expect(await read("3")).toEqual({ kind: "missing", where: "issue #3 of a/ledger" });
    expect(await read("4")).toMatchObject({ kind: "refused", reason: expect.stringContaining("HTTP 404") });
    expect(await read("PROJ-1")).toMatchObject({ kind: "refused", reason: expect.stringContaining("issue number") });
    expect(await read("02")).toMatchObject({ kind: "refused" });
    expect(opened.n).toBe(1);
  });
});

describe("postableSpec (#542)", () => {
  const BODY = "# 6: a title\r\n\n## Intent\n\nSee #12 and mail a@b.example; `@types/node` and `/close` in code.\n";

  it("passes a body whose characters show, with CRLF line ends, references, mail addresses and code", () => {
    expect(postableSpec(BODY)).toEqual([]);
    expect(postableSpec(`${BODY}\n\`\`\`\n/close\n@alice\n\`\`\`\n`)).toEqual([]);
  });

  it("names each line that would run a GitLab quick action or notify a person, outside code", () => {
    expect(postableSpec(`${BODY}/close\n  /assign me\nask (@alice) and @bob.\n`)).toEqual([
      'line 6 starts with "/", which GitLab may run as a quick action: put it in backticks',
      'line 7 starts with "/", which GitLab may run as a quick action: put it in backticks',
      "line 8 mentions @alice, whom the git host would notify: put it in backticks",
    ]);
  });

  it("refuses a body that holds something shaped like a secret, which a person's yes would post as it is (#678)", () => {
    const token = fakeToken("github-classic");
    expect(postableSpec(`${BODY}Use ${token} to clone.\n`)).toEqual([
      "the text holds something shaped like a secret (a token, a key or a login): take it out; nothing is sent",
    ]);
    expect(postableSpec(`${BODY}\`\`\`\nGITLAB_TOKEN=abc12345\n\`\`\`\n`)).toHaveLength(1);
  });

  it("passes a body whose prose names a token or a password, or holds a placeholder (#686)", () => {
    const prose = [
      "the token: is read from the env",
      "password: see the how-to",
      "the password: field is never hashed",
      "- AC2: a `password:` line with no value is refused",
      "Set `TOKEN=<token>` or TOKEN=${GITHUB_TOKEN}, never TOKEN=… in a file.",
    ].join("\n");
    expect(postableSpec(`${BODY}${prose}\n`)).toEqual([]);
  });

  it("refuses a lone carriage return, a hidden character, a text not in NFC, and a body past the git host's limit", () => {
    expect(postableSpec(`${BODY}a\rb\n`)).toEqual([expect.stringContaining("do not show")]);
    expect(postableSpec(`${BODY}\u200b\n`)).toEqual([expect.stringContaining("do not show")]);
    expect(postableSpec(`${BODY}e\u0301\n`)).toEqual([expect.stringContaining("NFC")]);
    expect(postableSpec(`${BODY}${"x".repeat(MAX_BODY)}`)).toEqual([
      expect.stringContaining(`a git host keeps at most ${MAX_BODY}`),
    ]);
  });
});

describe("designProblems: the lanes that need a design hold its text in ## Design", () => {
  it("passes design text in feature and one-way door, with a link beside it as context", () => {
    for (const lane of ["feature", "one-way door"] as const) {
      expect(designProblems({ lane, design: "A reservation check in RenewalService; see docs/design.md" })).toEqual([]);
    }
  });

  it("refuses none in feature and one-way door, and lets the tiny and bug lanes say none", () => {
    expect(designProblems({ lane: "feature", design: "none" })).toEqual([
      expect.stringContaining("the feature lane needs a design"),
    ]);
    expect(designProblems({ lane: "one-way door", design: "None" })).toHaveLength(1);
    expect(designProblems({ lane: "bug", design: "none" })).toEqual([]);
    expect(designProblems({ lane: "tiny", design: "none" })).toEqual([]);
  });

  it("refuses a design that is only links, since the hash binds the section's text and not what a link points to", () => {
    for (const design of [
      "docs/design/renewals.md",
      "- https://example.com/design\n- [the design](https://example.com/d)",
      "`docs/x.md`, https://example.com/y",
    ]) {
      expect(designProblems({ lane: "feature", design })).toEqual([
        expect.stringContaining("the hash binds that text"),
      ]);
    }
  });
});
