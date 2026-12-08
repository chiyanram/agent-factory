// keys — every settings key, and its class, fixed in code (docs/explanation/architecture.md section 5 "Settings"). The class says
// how the layers combine (resolve.ts):
//
//   ladder      the strictest value wins; a lower layer may only climb      (dry run, a policy mode)
//   cap         the lowest value wins; a lower layer may only lower it      (a timeout, a policy cap)
//   allow-list  the team's entries stay; a lower layer adds only where the team marks the key open
//   deny-list   all layers add                                               (test files, one-way-door paths)
//   locked      the highest layer that sets it wins; a lower layer may only repeat it
//   preference  the lowest layer wins                                        (a model, a label)
//
// Every class but preference is a safety key: it only gets stricter in a lower layer. A file key is read from the
// files (team, project, user). A machine key is read from the files too, at its dotted name, and from its FACTORY_*
// variable, the lowest layer (#254); a module reads its resolved value only through machine.ts, never the variable
// (test/settings-read.test.ts fails on a direct read).
//
// A project-only key names one project's own place, so only the project file or its variable sets it, never a team
// or user file, which every project reads.

import { DEFAULT_POLICY, MAX_CAP, modesOf, POLICY_POINTS } from "../plugin/policy.js";
import { checkPluginList } from "../process/plugins.js";
import { TEST_FILES } from "../ready/floor.js";
import { checkLenses } from "../review/lens-list.js";
import { list, MACHINE_KEYS, oneOf, type MachineId, wholeNumber, word } from "./variables.js";

export type { MachineId } from "./variables.js";

export const CLASSES = ["ladder", "cap", "allow-list", "deny-list", "locked", "preference"] as const;
export type KeyClass = (typeof CLASSES)[number];

export const READY_MINUTES = { default: 30, most: 240 } as const;

export type Check = (value: unknown) => string;

type Common = {
  readonly id: string;
  readonly class: KeyClass;
  readonly about: string;
};

type Held = Common & {
  readonly path: readonly string[];
  readonly check: Check;
  readonly ladder?: readonly string[];
  readonly fallback?: unknown;
  readonly fixed?: unknown;
  readonly checkProject?: true;
  readonly within?: (lower: unknown, upper: unknown) => boolean;
  readonly projectOnly?: true;
};

export type FileKey = Held & { readonly where: "file" };

export type MachineKey = Held & { readonly where: "machine"; readonly env: string };

export type Key = FileKey | MachineKey;

const hosts: Check = (value) =>
  Array.isArray(value) && value.every(word) ? "" : 'a list of host names, such as ["api.anthropic.com"]';

const globs: Check = (value) => (Array.isArray(value) && value.every(word) ? "" : 'a list of globs, such as ["ci/**"]');

const flag: Check = (value) => (typeof value === "boolean" ? "" : "true or false");

const map: Check = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every(word)
    ? ""
    : 'a map of names, such as {"notify": "discord"}';

function policyKeys(point: (typeof POLICY_POINTS)[number]): readonly FileKey[] {
  return [
    {
      id: `policy.${point}.mode`,
      where: "file",
      path: ["policy", point, "mode"],
      class: "ladder",
      ladder: modesOf(point),
      check: oneOf(modesOf(point)),
      fallback: DEFAULT_POLICY[point].mode,
      about: `whether the coordinator may request ${point} (ADR-0014 P5)`,
    },
    {
      id: `policy.${point}.cap`,
      where: "file",
      path: ["policy", point, "cap"],
      class: "cap",
      check: wholeNumber(MAX_CAP),
      fallback: DEFAULT_POLICY[point].cap,
      about: `how many ${point} writes a ticket may request since its latest approval`,
    },
  ];
}

function exitCode(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 255;
}

export function infraExitWhy(value: unknown): string {
  return Array.isArray(value) && value.every(exitCode) ? "" : "a list of exit codes from 1 to 255";
}

const commands: Check = (value) =>
  Array.isArray(value) && value.every((c) => list(c) === "") ? "" : 'a list of commands, such as [["npm", "ci"]]';

function cacheKeys(): readonly FileKey[] {
  const key = (name: string, check: Check, about: string): FileKey => ({
    id: `cache.${name}`,
    where: "file",
    path: ["cache", name],
    class: "locked",
    check,
    fallback: [],
    projectOnly: true,
    checkProject: true,
    about,
  });
  return [
    key("warm", commands, "the commands the setup step runs to fill the dependency cache (read by box/cache.ts)"),
    key("images", list, "the images the setup step saves in the dependency cache for each vm runner to load"),
    key("keyFiles", list, "the repository files whose change makes a pass fill the dependency cache again"),
  ];
}

const FILE_KEYS: readonly FileKey[] = [
  {
    id: "gate",
    where: "file",
    path: ["gate"],
    class: "locked",
    check: oneOf(["forge-ci", "local"]),
    about: "where the gate's result comes from",
  },
  {
    id: "verify",
    where: "file",
    path: ["verify"],
    class: "locked",
    check: list,
    about: "the local verifier's one command, run with no shell",
  },
  {
    id: "ready.programs",
    where: "file",
    path: ["ready", "programs"],
    class: "allow-list",
    check: list,
    about: "the programs an evidence row may start with",
  },
  {
    id: "ready.timeoutMinutes",
    where: "file",
    path: ["ready", "timeoutMinutes"],
    class: "cap",
    check: wholeNumber(READY_MINUTES.most),
    fallback: READY_MINUTES.default,
    about: "the ready check's time per command",
  },
  {
    id: "ready.testFiles",
    where: "file",
    path: ["ready", "testFiles"],
    class: "deny-list",
    check: list,
    fallback: TEST_FILES,
    about: "the globs the test checks read as test files",
  },
  {
    id: "ready.judgeFiles",
    where: "file",
    path: ["ready", "judgeFiles"],
    class: "deny-list",
    check: globs,
    fallback: [],
    about: "the judge files this project adds to the built-in ones (read by ready/judge.ts judgeFiles, #231)",
  },
  {
    id: "egress.allow",
    where: "file",
    path: ["egress", "allow"],
    class: "allow-list",
    check: hosts,
    fallback: [],
    about: "the hosts the project's runners may reach",
  },
  {
    id: "connectors",
    where: "file",
    path: ["connectors"],
    class: "locked",
    check: map,
    fallback: {},
    about: "the connector that serves each extension point (ADR-0014 P3)",
  },
  {
    id: "plugins",
    where: "file",
    path: ["plugins"],
    class: "locked",
    check: checkPluginList,
    fallback: [],
    about: "the plugins the project installs, each name@marketplace, in order; none runs the built-in process",
  },
  ...POLICY_POINTS.flatMap(policyKeys),
  {
    id: "quarantine.checks",
    where: "file",
    path: ["quarantine", "checks"],
    class: "locked",
    check: (value) => (Array.isArray(value) ? "" : "a list of quarantined checks"),
    fallback: [],
    projectOnly: true,
    checkProject: true,
    about:
      "the CI jobs a person quarantined: check, owner, added, expires and ticket each (read by quarantine.ts, #485)",
  },
  {
    id: "infraExit",
    where: "file",
    path: ["infraExit"],
    class: "locked",
    check: infraExitWhy,
    fallback: [],
    projectOnly: true,
    checkProject: true,
    about:
      "the CI exits a person lists as infrastructure: a red with one runs the gate again once (read by infra-exit.ts)",
  },
  ...cacheKeys(),
  {
    id: "quarantine.maxDays",
    where: "file",
    path: ["quarantine", "maxDays"],
    class: "cap",
    check: wholeNumber(365),
    fallback: 14,
    about: "the most days a quarantine may last after its added day (read by quarantine.ts, #485)",
  },
  {
    id: "lanes.oneWayDoor",
    where: "file",
    path: ["lanes", "oneWayDoor"],
    class: "deny-list",
    check: list,
    fallback: [],
    about: "the paths whose change is a one-way door (read by the lane check, #230)",
  },
  {
    id: "review.lenses",
    where: "file",
    path: ["review", "lenses"],
    class: "locked",
    check: checkLenses,
    fallback: [],
    about:
      "the automated review's lenses, each a rubric and optional paths and lanes; none runs one finder on the baseline review checks (#237)",
  },
  {
    id: "approval.floor",
    where: "file",
    path: ["approval", "floor"],
    class: "locked",
    check: oneOf(["tiny"]),
    fixed: "tiny",
    about: "no lane above this one starts without a human approval; no layer or plugin can change it",
  },
  {
    id: "work",
    where: "file",
    path: ["work"],
    class: "ladder",
    ladder: [false, true].map(String),
    check: flag,
    fallback: false,
    checkProject: true,
    about:
      "true for a work project: nothing is ever committed to its product repo (P9); once set, no lower layer unsets it",
  },
  {
    id: "repoCommits",
    where: "file",
    path: ["repoCommits"],
    class: "ladder",
    ladder: [true, false].map(String),
    check: flag,
    fallback: false,
    checkProject: true,
    about:
      "true lets the factory commit the spec, the brief and the glossary to the product repo (P9); refused at work",
  },
];

export const KEYS: readonly Key[] = [...FILE_KEYS, ...MACHINE_KEYS];

export const PROJECT_META = "team";
export const TEAM_META = "modes";

export function isSafety(key: Key): boolean {
  return key.class !== "preference";
}

export function fileKeys(): readonly FileKey[] {
  return FILE_KEYS;
}

export function machineKeys(): readonly (MachineKey & { readonly id: MachineId })[] {
  return MACHINE_KEYS;
}

export function keyById(id: string): Key | undefined {
  return KEYS.find((k) => k.id === id);
}
