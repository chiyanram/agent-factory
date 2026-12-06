// infraExit: the exits a person lists in the project file, which sort a red gate as infrastructure (#873)
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readInfraExit } from "../src/core/process/infra-exit.js";
import { fileKeys } from "../src/core/settings/keys.js";
import { tempDir } from "./temp.js";

let home = "";
beforeEach(() => {
  home = tempDir("factory-infra-exit-");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function projectFile(value: object): void {
  mkdirSync(join(home, "projects"), { recursive: true });
  writeFileSync(join(home, "projects", "ledger.json"), JSON.stringify(value));
}

describe("readInfraExit", () => {
  it("reads the list of exits from the project file; none, or no file, is the empty list", async () => {
    expect(await readInfraExit({ home, project: "ledger" })).toEqual({ kind: "ok", value: [] });
    projectFile({ gate: "forge-ci" });
    expect(await readInfraExit({ home, project: "ledger" })).toEqual({ kind: "ok", value: [] });
    projectFile({ gate: "forge-ci", infraExit: [137, 75] });
    expect(await readInfraExit({ home, project: "ledger" })).toEqual({ kind: "ok", value: [137, 75] });
  });

  it("refuses an exit that is not a whole number from 1 to 255, or a value that is not a list", async () => {
    for (const bad of [[0], [256], ["137"], [1.5], 137]) {
      projectFile({ infraExit: bad });
      expect(await readInfraExit({ home, project: "ledger" })).toMatchObject({
        kind: "failed",
        reason: expect.stringContaining("must be a list of exit codes from 1 to 255"),
      });
      expect(await readInfraExit({ home, project: "ledger" })).toMatchObject({
        reason: expect.stringContaining("infraExit in "),
      });
    }
  });

  it("is a key of the project file alone: no team or user file, branch or rules pack sets it", () => {
    expect(fileKeys().find((k) => k.id === "infraExit")).toMatchObject({
      path: ["infraExit"],
      projectOnly: true,
      checkProject: true,
    });
  });
});
