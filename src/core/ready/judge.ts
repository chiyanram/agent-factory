// judge — the judge files of a change (#231; GLOSSARY "Judge files"; test check S4): the files that judge the work, so a
// change to one is a change to how the change is judged. The floor guard (floor.ts) stops a change that touches one.
//
//   verify       the files the project's verify command names: each word that is a path, and the files its program
//                reads (make: the makefiles; npm: package.json; gradlew: the wrapper; and the like)
//   test config  jest, vitest and playwright config, junit-platform.properties, pytest.ini, conftest.py
//   the project  the project file's "ready.judgeFiles": more globs, added to the list, never in place of it
//
// A build file or dependency manifest is not one: the review's status box lists it for the person (review/status.ts),
// since nearly every feature adds a dependency and a patch bump goes through (CR3). Only its judge keys judge the work,
// so the floor guard stops a changed line that names one or sits inside one:
//
//   Gradle     a test task (test, check, testing, a task of type Test), JaCoCo and Kover, a coverage minimum
//   Maven      the surefire, failsafe and JaCoCo plugins, skipTests, skipITs, maven.test.*, testFailureIgnore
//   npm        a test or coverage script, jest, c8, nyc, mocha or ava config, coverageThreshold
//   pyproject  the [tool.pytest…] and [tool.coverage…] tables
//
// A line sits inside a key when the key opens a block around it: braces in Gradle and JSON, a tag in XML, named by the
// artifactId inside it, and the table header above it in TOML. A project that wants a whole build file judged names it
// in "ready.judgeFiles".
//
// The list is a deny-list settings key: every layer adds, none removes. judgeFiles is the one place it is read, so the
// settings layers (#229) can resolve "ready.judgeFiles" and hand it here.

import type { Argv, ProjectFile } from "../project.js";

export const TEST_CONFIG: readonly string[] = [
  "**/jest.config.*",
  "**/vitest.config.*",
  "**/vitest.workspace.*",
  "**/playwright.config.*",
  "**/junit-platform.properties",
  "**/pytest.ini",
  "**/conftest.py",
];

const PROGRAM_FILES: Readonly<Record<string, readonly string[]>> = {
  make: ["Makefile", "makefile", "GNUmakefile"],
  gmake: ["Makefile", "makefile", "GNUmakefile"],
  npm: ["package.json"],
  pnpm: ["package.json"],
  yarn: ["package.json"],
  gradlew: ["gradlew", "gradle/wrapper/**"],
  gradle: ["build.gradle", "build.gradle.kts"],
  mvnw: ["mvnw", ".mvn/**"],
  mvn: ["pom.xml", ".mvn/**"],
  tox: ["tox.ini"],
  pytest: ["pytest.ini", "setup.cfg", "pyproject.toml", "tox.ini"],
  just: ["justfile", "Justfile"],
  task: ["Taskfile.yml", "Taskfile.yaml"],
};

const PATHLIKE = /^[^-].*(?:\/|\.[A-Za-z0-9]+$)/;

function plain(word: string): string {
  const path = word.replace(/^(?:\.\/)+/, "");
  return path.endsWith("/") ? `${path}**` : path;
}

export function verifyFiles(verify: Argv): readonly string[] {
  const [program, ...rest] = verify;
  const name = plain(program).split("/").at(-1) ?? "";
  const own = Object.hasOwn(PROGRAM_FILES, name) ? (PROGRAM_FILES[name] ?? []) : [];
  const named = [program, ...rest].filter((w) => PATHLIKE.test(w) || w.startsWith("./")).map(plain);
  return [...new Set([...own, ...named])].filter((w) => w !== "" && !w.includes(".."));
}

export function judgeFiles(project: ProjectFile): readonly string[] {
  const verify = project.gate.kind === "local" ? verifyFiles(project.gate.verify) : [];
  return [...new Set([...TEST_CONFIG, ...verify, ...project.ready.judgeFiles])];
}

type Nesting = { readonly opens: RegExp; readonly closes: RegExp; readonly names: RegExp };

type Keys = {
  readonly file: RegExp;
  readonly key: RegExp;
  readonly around: (text: readonly string[], line: number) => readonly string[];
};

const NEVER = /(?!)/;
const BRACES: Nesting = { opens: /\{/g, closes: /\}/g, names: NEVER };
const TAGS: Nesting = { opens: /<[A-Za-z_][^<>]*(?<!\/)>/g, closes: /<\/[^<>]*>/g, names: /<artifactId>/ };

const GRADLE_KEY =
  /^\s*(?:test|check|testing)\s*[{.]|\btasks?\b.*(?:\.(?:test|check)\b|<Test>|\(\s*Test\b|,\s*Test\b|["'](?:test|check)["'])|\bTest::class\b|\bJvmTestSuite\b|\b(?:jacoco|kover)\w*|\bviolationRules\b|\bmin(?:Bound|Value|imum)\b/;
const MAVEN_KEY =
  /maven-(?:surefire|failsafe)-plugin|jacoco-maven-plugin|<(?:skipTests|skipITs|testFailureIgnore|failIfNoTests|maven\.test\.[\w.]+|jacoco\.(?:skip|haltOnFailure))>/;
const NPM_KEY =
  /^\s*"(?:pre|post)?(?:test|coverage)(?::[^"]*)?"\s*:\s*"|^\s*"(?:jest|c8|nyc|mocha|ava)"\s*:\s*\{|"(?:coverageThreshold|check-coverage)"/;
const PYPROJECT_KEY = /^\s*\[+\s*tool\.(?:pytest|coverage)\b/;

function count(line: string, pattern: RegExp): number {
  return line.match(pattern)?.length ?? 0;
}

function nested(n: Nesting): (text: readonly string[], line: number) => readonly string[] {
  return (text, line) => {
    let balance = 0;
    return text
      .slice(0, line - 1)
      .toReversed()
      .filter((here) => {
        balance += count(here, n.closes) - count(here, n.opens);
        const opener = balance < 0;
        balance = Math.max(balance, 0);
        return opener || (balance === 0 && n.names.test(here));
      });
  };
}

function table(text: readonly string[], line: number): readonly string[] {
  const header = text.slice(0, line - 1).findLast((here) => here.startsWith("["));
  return header === undefined ? [] : [header];
}

const KEYS: readonly Keys[] = [
  { file: /(^|\/)build\.gradle(\.kts)?$/, key: GRADLE_KEY, around: nested(BRACES) },
  { file: /(^|\/)pom\.xml$/, key: MAVEN_KEY, around: nested(TAGS) },
  { file: /(^|\/)package\.json$/, key: NPM_KEY, around: nested(BRACES) },
  { file: /(^|\/)pyproject\.toml$/, key: PYPROJECT_KEY, around: table },
];

export function hasJudgeKeys(path: string): boolean {
  return KEYS.some((k) => k.file.test(path));
}

export function judgeKeyAt(path: string, text: readonly string[], line: number): boolean {
  const keys = KEYS.find((k) => k.file.test(path));
  const here = text[line - 1] ?? "";
  return keys !== undefined && [here, ...keys.around(text, line)].some((l) => keys.key.test(l));
}
