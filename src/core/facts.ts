// facts — the change's facts and the lane they give (docs/explanation/architecture.md section 3 "Lane"). The grill
// writes them in the spec's "## Facts" section, one line each, with evidence: "- <fact>: yes|no — <evidence>", or a
// number for modules and open-questions. A person approves the facts, never a lane word; this table, in code, gives the
// lane (P1), and the two raises in lane.ts and ready/lane.ts can only raise it (P21).
//
// The code shows three facts: door-path (a Planned file under the project's one-way-door paths, checked by lane.ts
// against the settings), docs-only (every Planned file is a doc; a config file counts as code) and modules (the
// distinct parent folders of the Planned files). The grill asks the other five in plain words, so their evidence is the
// person's "quote" (who, round n), or "n/a" when only docs are planned. open-questions counts the first grill round.
//
// The table, first match wins:
//
//   door-path · stored-data · public-contract · deploy-step   one-way door
//   new-behaviour                                              feature
//   defect                                                     bug
//   docs-only                                                  tiny
//   none of them: code with no new behaviour and no defect     feature, so a refactor gets no test-first run
//
// Pure: it imports only lane-order.ts, so the decision table may read it.

import type { Lane } from "./lane-order.js";

const YES_NO = [
  "door-path",
  "docs-only",
  "stored-data",
  "public-contract",
  "deploy-step",
  "new-behaviour",
  "defect",
] as const;
const COUNTS = ["modules", "open-questions"] as const;
const ORDER = [
  "door-path",
  "docs-only",
  "modules",
  "stored-data",
  "public-contract",
  "deploy-step",
  "new-behaviour",
  "defect",
  "open-questions",
] as const;
const GRILL: ReadonlySet<string> = new Set([
  "stored-data",
  "public-contract",
  "deploy-step",
  "new-behaviour",
  "defect",
]);

type YesNo = (typeof YES_NO)[number];
type Count = (typeof COUNTS)[number];
export type FactName = (typeof ORDER)[number];

export type Facts = {
  readonly says: Readonly<Record<YesNo, boolean>>;
  readonly counts: Readonly<Record<Count, number>>;
  readonly evidence: ReadonlyMap<FactName, string>;
};

export type FactsRead =
  | { readonly kind: "ok"; readonly facts: Facts }
  | { readonly kind: "invalid"; readonly problems: readonly string[] };

const LINE = /^\s*[-*+]\s+([A-Za-z-]+)\s*:\s*(\S+)\s*(?:—\s*(.*\S))?\s*$/;
const QUOTE = /^".+"\s*\(.+,\s*round\s+\d+\)$/;
const NA = /^n\/a\b/i;
const DOC = /\.(?:md|mdx|markdown|rst|adoc|asciidoc|txt)$/i;
const DOC_NAME = /(?:^|\/)(?:README|LICENSE|LICENCE|NOTICE|AUTHORS|CONTRIBUTORS|CHANGELOG|COPYING)(?:\.[^/]*)?$/i;

export function isDoc(path: string): boolean {
  return DOC.test(path) || DOC_NAME.test(path);
}

type Raw = { readonly name: string; readonly value: string; readonly evidence: string };

function rawOf(match: RegExpExecArray): Raw {
  const [, name = "", value = "", evidence = ""] = match;
  return { name: name.toLowerCase(), value: value.toLowerCase(), evidence };
}

function rawLines(body: string): readonly Raw[] {
  return body.split("\n").flatMap((line) => {
    const m = LINE.exec(line);
    return m === null ? [] : [rawOf(m)];
  });
}

function isFact(name: string): name is FactName {
  return (ORDER as readonly string[]).includes(name);
}

function valueProblem(raw: Raw): string {
  if ((COUNTS as readonly string[]).includes(raw.name)) {
    return /^\d+$/.test(raw.value) ? "" : `the fact ${raw.name} must be a number, got "${raw.value}"`;
  }
  return raw.value === "yes" || raw.value === "no" ? "" : `the fact ${raw.name} must be yes or no, got "${raw.value}"`;
}

function notAsked(raw: Raw, docsOnly: boolean): boolean {
  return docsOnly && raw.value === "no" && NA.test(raw.evidence);
}

function evidenceHolds(raw: Raw, docsOnly: boolean): boolean {
  return !GRILL.has(raw.name) || QUOTE.test(raw.evidence) || notAsked(raw, docsOnly);
}

function evidenceProblem(raw: Raw, docsOnly: boolean): string {
  if (raw.evidence === "") {
    return `the fact ${raw.name} has no evidence: write '- ${raw.name}: yes|no — <file:line or "quote" (who, round n)>'`;
  }
  if (evidenceHolds(raw, docsOnly)) {
    return "";
  }
  return `the fact ${raw.name} is asked in the grill: its evidence must be the person's "quote" (who, round n)`;
}

function lineProblems(raws: readonly Raw[]): readonly string[] {
  const docsOnly = raws.some((r) => r.name === "docs-only" && r.value === "yes");
  const seen = new Set<string>();
  return raws.flatMap((raw) => {
    if (!isFact(raw.name)) {
      return [`the '## Facts' section names an unknown fact "${raw.name}"`];
    }
    if (seen.has(raw.name)) {
      return [`the fact ${raw.name} appears more than once`];
    }
    seen.add(raw.name);
    const problem = valueProblem(raw) || evidenceProblem(raw, docsOnly);
    return problem === "" ? [] : [problem];
  });
}

function missing(raws: readonly Raw[]): readonly string[] {
  return ORDER.filter((name) => !raws.some((r) => r.name === name)).map(
    (name) => `the '## Facts' section has no line for ${name}`,
  );
}

function factsOf(raws: readonly Raw[]): Facts {
  const of = (name: FactName): Raw => raws.find((r) => r.name === name) ?? { name, value: "", evidence: "" };
  const yes = (name: YesNo): boolean => of(name).value === "yes";
  return {
    says: {
      "door-path": yes("door-path"),
      "docs-only": yes("docs-only"),
      "stored-data": yes("stored-data"),
      "public-contract": yes("public-contract"),
      "deploy-step": yes("deploy-step"),
      "new-behaviour": yes("new-behaviour"),
      defect: yes("defect"),
    },
    counts: { modules: Number(of("modules").value), "open-questions": Number(of("open-questions").value) },
    evidence: new Map(ORDER.map((n) => [n, of(n).evidence])),
  };
}

export function parseFacts(body: string): FactsRead {
  const raws = rawLines(body);
  const problems = [...missing(raws), ...lineProblems(raws)];
  return problems.length > 0 ? { kind: "invalid", problems } : { kind: "ok", facts: factsOf(raws) };
}

export function checkFacts(section: string, planned: readonly string[]): FactsRead {
  if (section.trim() === "") {
    return {
      kind: "invalid",
      problems: [
        "missing a '## Facts' section: the change's facts, each with its evidence, as the template lists them",
      ],
    };
  }
  const read = parseFacts(section);
  if (read.kind === "invalid" || planned.length === 0) {
    return read;
  }
  const problems = factProblems(read.facts, planned);
  return problems.length > 0 ? { kind: "invalid", problems } : read;
}

export type FactsLane = { readonly lane: Lane; readonly why: string };

const TABLE: readonly { readonly fact: YesNo; readonly lane: Lane; readonly says: string }[] = [
  { fact: "door-path", lane: "one-way door", says: "a Planned file is under a one-way-door path" },
  { fact: "stored-data", lane: "one-way door", says: "data already stored changes" },
  { fact: "public-contract", lane: "one-way door", says: "something outside this repo breaks" },
  { fact: "deploy-step", lane: "one-way door", says: "a deploy step cannot be undone" },
  { fact: "new-behaviour", lane: "feature", says: "someone can do something new" },
  { fact: "defect", lane: "bug", says: "something is broken today" },
  { fact: "docs-only", lane: "tiny", says: "only docs change" },
];

export const NO_FACT: FactsLane = { lane: "feature", why: "it changes code with no new behaviour and no defect" };

export function factsLane(facts: Facts): FactsLane {
  const row = TABLE.find((r) => facts.says[r.fact]);
  return row === undefined ? NO_FACT : { lane: row.lane, why: `${row.says} (${facts.evidence.get(row.fact) ?? ""})` };
}

export type PlannedFacts = { readonly docsOnly: boolean; readonly modules: number };

function parentOf(path: string): string {
  const at = path.lastIndexOf("/");
  return at <= 0 ? "." : path.slice(0, at);
}

export function plannedFacts(planned: readonly string[]): PlannedFacts {
  return { docsOnly: planned.length > 0 && planned.every(isDoc), modules: new Set(planned.map(parentOf)).size };
}

function docsProblem(facts: Facts, planned: readonly string[]): readonly string[] {
  const code = planned.find((p) => !isDoc(p));
  if (facts.says["docs-only"] && code !== undefined) {
    return [`the fact docs-only says yes, but ${code} is planned and is not a doc`];
  }
  return !facts.says["docs-only"] && plannedFacts(planned).docsOnly
    ? ["the fact docs-only says no, but every Planned file is a doc"]
    : [];
}

export function factProblems(facts: Facts, planned: readonly string[]): readonly string[] {
  const modules = plannedFacts(planned).modules;
  const folders = modules === 1 ? "folder" : "folders";
  return [
    ...docsProblem(facts, planned),
    ...(facts.counts.modules === modules
      ? []
      : [
          `the fact modules says ${facts.counts.modules}, but the Planned files have ${modules} distinct parent ${folders}`,
        ]),
  ];
}
