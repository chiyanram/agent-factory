import { describe, expect, it } from "vitest";
import { othersIn, othersOnHost } from "../src/core/box/people.js";

const PASSWD = [
  "root:x:0:0:root:/root:/bin/bash",
  "daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin",
  "postgres:x:114:120:PostgreSQL administrator:/var/lib/postgresql:/bin/bash",
  "nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin",
  "ram:x:1000:1000:Ram:/home/ram:/bin/bash",
  "factory:x:998:998::/home/factory:/usr/sbin/nologin",
  "ana:x:1001:1001::/srv/ana:/bin/zsh",
  "",
  "# a comment line",
  "broken:x:notanumber:1::/home/broken:/bin/sh",
].join("\n");

describe("who else has an account on this Linux host (ADR-0032 V1)", () => {
  it("names each other person: a uid of 1000 or more, or a home under /home; never the one it runs as", () => {
    expect(othersIn(PASSWD, 1000)).toEqual(["factory", "ana"]);
    expect(othersIn(PASSWD, 998)).toEqual(["ram", "ana"]);
  });

  it("leaves out system accounts, nobody, root and lines it cannot read, so a one-person laptop has no one else", () => {
    const laptop = PASSWD.split("\n")
      .filter((line) => !/^(factory|ana):/.test(line))
      .join("\n");
    expect(othersIn(laptop, 1000)).toEqual([]);
  });

  it("reads /etc/passwd, and says so when it cannot", async () => {
    const read = async (path: string) => (path === "/etc/passwd" ? PASSWD : "");
    expect(await othersOnHost(1000, read)).toEqual({ kind: "ok", value: ["factory", "ana"] });
    const fails = async () => Promise.reject(new Error("EACCES: permission denied"));
    expect(await othersOnHost(1000, fails)).toEqual({
      kind: "failed",
      reason: "cannot read /etc/passwd to see who else has an account on this host: EACCES: permission denied",
    });
  });
});
