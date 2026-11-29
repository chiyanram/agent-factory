// P18 (docs/CONSTITUTION.md): one contract with the rules pack. The engine names skills, and skills main holds each
// skill the engine names, so a rulebook change that drops one fails the next pull request's CI (ADR-0027).
import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { RETRO_SKILL } from "../src/core/retro/draft.js";
import { BASELINE } from "../src/core/review/rules.js";

const PACK = process.env.FACTORY_RULES_PACK ?? "";
const IN_CI = (process.env.CI ?? "") !== "";
const NAMED = [...new Set([...BASELINE, RETRO_SKILL])].toSorted();

describe("P18: skills main holds each skill the engine names", () => {
  it.runIf(IN_CI && PACK === "")("CI names its checkout of skills main in FACTORY_RULES_PACK", () => {
    expect(PACK).not.toBe("");
  });

  it.runIf(PACK !== "")("AC-3 the rulebook plugin at skills main has skills/<name>/SKILL.md for every name", () => {
    const missing = NAMED.filter((name) => !existsSync(join(PACK, "plugins", "rulebook", "skills", name, "SKILL.md")));
    expect(NAMED.length).toBeGreaterThan(0);
    expect(missing).toEqual([]);
  });
});
