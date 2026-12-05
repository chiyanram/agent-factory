import { describe, expect, it } from "vitest";
import { saidOnce } from "../src/core/dispatch/said-once.js";

describe("a service loop's log says a thing once (#999)", () => {
  it("does not print a line the pass before printed, through whichever log it came", () => {
    const pass: string[] = [];
    const loop: string[] = [];
    const said = saidOnce();
    const byPass = said.through((l) => pass.push(l));
    const byLoop = said.through((l) => loop.push(l));
    for (let n = 0; n < 3; n += 1) {
      byPass("PROJ-1: wait: waiting on CI");
      byLoop("in flight: PROJ-1 (waiting on CI); next pass in 5 min");
      said.settle();
    }
    expect(pass).toEqual(["PROJ-1: wait: waiting on CI"]);
    expect(loop).toEqual(["in flight: PROJ-1 (waiting on CI); next pass in 5 min"]);
  });

  it("prints a changed line at once, and a line again when it comes back after a pass without it", () => {
    const lines: string[] = [];
    const said = saidOnce();
    const log = said.through((l) => lines.push(l));
    log("PROJ-1: wait: waiting on CI");
    said.settle();
    log("PROJ-1: wait: waiting on CI");
    log("PROJ-2: writer (fix)");
    expect(lines).toEqual(["PROJ-1: wait: waiting on CI", "PROJ-2: writer (fix)"]);
    said.settle();
    log("PROJ-2: done");
    said.settle();
    log("PROJ-1: wait: waiting on CI");
    expect(lines.slice(2)).toEqual(["PROJ-2: done", "PROJ-1: wait: waiting on CI"]);
  });
});
