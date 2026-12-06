// secret-scan — the host's scan of what a run hands it to publish: the lines each pushed commit adds, each commit's
// message, and the implementer's `.factory/pr.md` (P4; ADR-0012 S6, S13). Each rule sits on a fixed rung:
//   enforce  the run's own model token, matched by its value, or the shape of a Claude or Copilot model token. The
//            push is refused and that pr.md is neither posted nor kept. The token sits in the runner's environment,
//            and a Bash command can read it from /proc/$PPID/environ whatever CLAUDE_CODE_SUBPROCESS_ENV_SCRUB does,
//            so a run can write it out.
//   observe  any other shape scrub.ts replaces. One line on the host's log names the place and the rule, and the
//            push goes on (a posted pr.md is scrubbed already), so a person can judge the false positives first.
// A finding names its rule, commit, file and line, never the text it matched.
//
// Only what a push adds is scanned: a merge against its first parent, and no binary file. A token written encoded,
// split across lines or inside a binary file passes.

import type { Done } from "./forge/api.js";
import { hostGit, type GitResult } from "./git.js";
import { newCommits, type Guard } from "./push.js";
import { scrubSecrets } from "./scrub.js";
import { MODEL_TOKEN_VARIABLES } from "./token/rules.js";

export type Rung = "enforce" | "observe";
export type Finding = { readonly rung: Rung; readonly rule: string; readonly where: string };
export type Scan = { readonly known: readonly string[]; readonly observe: (line: string) => void };

export const LOG_OBSERVED = (line: string): void => {
  process.stderr.write(line);
};

export const NO_KNOWN: Scan = { known: [], observe: LOG_OBSERVED };

const KNOWN_LENGTH = 20;

const SHAPES: readonly { readonly rule: string; readonly pattern: RegExp }[] = [
  { rule: "a Claude token's shape", pattern: /\bsk-ant-[a-z]{3}\d{2}-[\w-]{80,}/ },
  { rule: "a Copilot token's shape", pattern: /\bgithub_pat_\w{80,}/ },
];

const OBSERVED = "a secret's shape (scrub.ts)";

const RENEW_ANY =
  "treat the model token as leaked: revoke it and make a new one (agent-factory setup claude, or setup copilot)";

export function knownTokens(login: Readonly<Record<string, string>>): readonly string[] {
  return MODEL_TOKEN_VARIABLES.flatMap((name) => {
    const value = login[name];
    return value !== undefined && value.length >= KNOWN_LENGTH ? [value] : [];
  });
}

function lineFinding(line: string, where: string, known: readonly string[]): Finding | undefined {
  if (known.some((token) => token.length >= KNOWN_LENGTH && line.includes(token))) {
    return { rung: "enforce", rule: "the run's model token", where };
  }
  const shape = SHAPES.find((s) => s.pattern.test(line));
  if (shape !== undefined) {
    return { rung: "enforce", rule: shape.rule, where };
  }
  return scrubSecrets(line) === line ? undefined : { rung: "observe", rule: OBSERVED, where };
}

type Line = { readonly where: string; readonly text: string };

function findings(lines: readonly Line[], known: readonly string[]): readonly Finding[] {
  return lines.flatMap((l) => {
    const found = lineFinding(l.text, l.where, known);
    return found === undefined ? [] : [found];
  });
}

function numbered(text: string, where: string): readonly Line[] {
  return text.split("\n").map((line, i) => ({ where: `${where}:${i + 1}`, text: line }));
}

export function scanText(text: string, where: string, known: readonly string[]): readonly Finding[] {
  return findings(numbered(text, where), known);
}

function verdict(
  found: readonly Finding[],
  scan: Scan,
  what: { readonly goesOn: string; readonly stop: string },
): Done {
  for (const f of found.filter((x) => x.rung === "observe")) {
    scan.observe(`secret scan, observe: ${f.where} holds ${f.rule}; ${what.goesOn}\n`);
  }
  const blocked = found.find((f) => f.rung === "enforce");
  return blocked === undefined
    ? { kind: "ok" }
    : { kind: "failed", reason: `refused: ${blocked.where} holds ${blocked.rule}; ${what.stop}; ${RENEW_ANY}` };
}

export function prVerdict(text: string, scan: Scan): Done {
  return verdict(scanText(text, "pr.md", scan.known), scan, {
    goesOn: "posted scrubbed",
    stop: "nothing was pushed and that pr.md is neither posted nor kept",
  });
}

type Walk = { readonly sha: string; readonly path: string; readonly at: number; readonly hunk: boolean };
type Walked = { readonly walk: Walk; readonly lines: readonly Line[] };

const HUNK = /^@@ -\S+ \+(\d+)/;

function header(walk: Walk, line: string): Walk {
  const hunk = HUNK.exec(line);
  if (hunk !== null) {
    return { ...walk, hunk: true, at: Number(hunk[1]) };
  }
  return line.startsWith("+++ ") ? { ...walk, path: line.slice(4).replace(/^b\//, "") } : walk;
}

function inHunk(walked: Walked, line: string): Walked {
  const { walk } = walked;
  if (line.startsWith("+")) {
    const added = { where: `commit ${walk.sha} ${walk.path}:${walk.at}`, text: line.slice(1) };
    return { walk: { ...walk, at: walk.at + 1 }, lines: [...walked.lines, added] };
  }
  return line.startsWith("@@") ? { ...walked, walk: header(walk, line) } : walked;
}

function step(walked: Walked, line: string): Walked {
  if (line.startsWith("diff --git ")) {
    return { ...walked, walk: { ...walked.walk, hunk: false } };
  }
  return walked.walk.hunk ? inHunk(walked, line) : { ...walked, walk: header(walked.walk, line) };
}

function patchLines(sha: string, patch: string): readonly Line[] {
  const start: Walked = { walk: { sha, path: "", at: 0, hunk: false }, lines: [] };
  return patch.split("\n").reduce(step, start).lines;
}

function commitLines(head: string, patch: string): readonly Line[] {
  const cut = head.indexOf("\n");
  const sha = head.slice(0, Math.min(8, cut === -1 ? head.length : cut));
  const message = cut === -1 ? "" : head.slice(cut + 1);
  return [...numbered(message, `commit ${sha} message`), ...patchLines(sha, patch)];
}

export function pushedLines(log: string): readonly Line[] {
  const parts = log.split("\0").slice(1);
  return parts.flatMap((part, i) => (i % 2 === 0 ? commitLines(part, parts[i + 1] ?? "") : []));
}

function unread(commit: string, result: Exclude<GitResult, { kind: "ok" }>): Done {
  const said = result.kind === "refused" ? result.reason : result.stderr.trim().split("\n").slice(-1).join("");
  return { kind: "failed", reason: `cannot read the commits of ${commit.slice(0, 8)} to scan them: ${said}` };
}

export function noSecretsPushed(env: NodeJS.ProcessEnv, scan: Scan = NO_KNOWN): Guard {
  return async (input) => {
    const log = await hostGit({
      args: [
        "log",
        "-p",
        "-U0",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--diff-merges=first-parent",
        "--format=%x00%H%n%B%x00",
        ...newCommits(input),
      ],
      repo: { kind: "repo", path: input.repo },
      env: { ...env, GIT_NO_REPLACE_OBJECTS: "1" },
      stdin: { kind: "none" },
    });
    if (log.kind !== "ok") {
      return unread(input.commit, log);
    }
    return verdict(findings(pushedLines(log.stdout), scan.known), scan, {
      goesOn: "pushed anyway",
      stop: "nothing was pushed",
    });
  };
}
