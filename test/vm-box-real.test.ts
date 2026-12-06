// The vm box on a real docker (#181; ADR-0012 S6, S15): the box-contract canary proves what the box hands the docker
// CLI; this proves what the process inside the box actually sees. It needs Sysbox and a built box image, so it runs on
// the VM and is skipped elsewhere, always with the reason. It also proves the box caps hold under Sysbox: a command that
// allocates past a small memory cap reads as oomKilled, from docker's own OOMKilled. And it proves the start's sweep
// on a real docker: a labelled box whose run is gone is removed, and one whose run is alive, or a container with no
// label, is left. The sweep removes every such orphan on this docker, as the orchestrator's start does:
//
//   FACTORY_TEST_BOX_IMAGE=<the image ID from agent-factory box build> npx vitest run test/vm-box-real.test.ts

import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { pinImage } from "../src/core/box/choose.js";
import { hostDocker } from "../src/core/box/docker.js";
import type { Box, BoxSpec, PinnedImage, Session } from "../src/core/box/types.js";
import { vmBox } from "../src/core/box/vm.js";
import { DEFAULT_BOX_CAPS } from "../src/core/box/limits.js";
import { removeOrphans } from "../src/core/box/orphans.js";
import { liveRun } from "../src/core/dispatch/sweep.js";
import { runProcess } from "../src/core/forge/api.js";
import { fakeToken } from "./planted.js";

const SECRET_LIKE = /TOKEN|KEY|SECRET|PASSWORD/i;

const network = `factory-canary-${randomUUID().slice(0, 8)}`;
const docker = hostDocker(process.env, runProcess);
const dockerCli = (args: readonly string[]) => docker.run({ bin: docker.bin, args, stdin: "", env: docker.env });

afterEach(async () => {
  await dockerCli(["network", "rm", network]);
});

const planted = {
  canary: `canary-${randomUUID()}`,
  ghToken: fakeToken("github-classic", randomUUID().replaceAll("-", "")),
};
const host = { ...process.env, FACTORY_CANARY: planted.canary, GH_TOKEN: planted.ghToken };

type Opened =
  | { readonly kind: "ready"; readonly box: Box; readonly image: PinnedImage }
  | { readonly kind: "skip"; readonly why: string };

const OWNER = { uid: process.getuid?.() ?? -1, gid: process.getgid?.() ?? -1 };

function pinned(ref: string): PinnedImage {
  const image = pinImage(ref);
  if (image.kind === "refused") {
    throw new Error(image.reason);
  }
  return image;
}

const SMALL = { memoryMiB: 256, swapMiB: 0, cpus: 1, pids: 256, homeMiB: 64 };

async function opened(ref: string, caps = DEFAULT_BOX_CAPS): Promise<Opened> {
  if (ref === "") {
    return { kind: "skip", why: "set FACTORY_TEST_BOX_IMAGE to an image ID from agent-factory box build to run this" };
  }
  const image = pinned(ref);
  const box = vmBox({ docker: hostDocker(host, runProcess), image: image.ref, owner: OWNER, caps });
  const probe = await box.probe();
  return probe.kind === "ready"
    ? { kind: "ready", box, image }
    : { kind: "skip", why: `no vm box here: ${probe.reason}` };
}

async function envIn(box: Box, spec: BoxSpec): Promise<string> {
  const started = await box.start(spec);
  if (started.kind !== "started") {
    throw new Error(started.reason);
  }
  const ran = await box.run({
    session: started.session,
    command: { argv: ["env"], stdin: { kind: "none" }, timeoutSeconds: 60 },
  });
  await box.stop(started.session);
  if (ran.kind !== "exited") {
    throw new Error(`env did not run: ${JSON.stringify(ran)}`);
  }
  return ran.stdout;
}

function namesOf(stdout: string): readonly string[] {
  return stdout
    .split("\n")
    .filter((l) => l.includes("="))
    .map((l) => l.slice(0, l.indexOf("=")));
}

describe("the vm box on a real docker (#181)", () => {
  it("shows the run no host variable: not the canary, not GH_TOKEN, no undeclared secret-like name", async (ctx) => {
    const found = await opened(process.env.FACTORY_TEST_BOX_IMAGE ?? "");
    if (found.kind === "skip") {
      ctx.skip(found.why);
    }
    if (found.kind !== "ready") return;
    const made = await dockerCli(["network", "create", "--internal", network]);
    expect(made).toMatchObject({ code: 0 });
    const spec: BoxSpec = {
      image: found.image,
      worktree: process.cwd(),
      readOnly: [],
      env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-declared" },
      proxy: "http://factory-egress-canary:3128",
      network,
      labels: { project: "canary", ticket: "none" },
    };
    const stdout = await envIn(found.box, spec);
    const names = namesOf(stdout);
    expect(names).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(names.filter((n) => n === "FACTORY_CANARY" || n === "GH_TOKEN")).toEqual([]);
    expect([planted.canary, planted.ghToken].filter((v) => stdout.includes(v))).toEqual([]);
    expect(names.filter((n) => SECRET_LIKE.test(n) && !Object.hasOwn(spec.env, n))).toEqual([]);
  });

  it("reads a command past the box's memory cap as oomKilled, and the box's HOME has its size", async (ctx) => {
    const found = await opened(process.env.FACTORY_TEST_BOX_IMAGE ?? "", SMALL);
    if (found.kind === "skip") {
      ctx.skip(found.why);
    }
    if (found.kind !== "ready") return;
    const made = await dockerCli(["network", "create", "--internal", network]);
    expect(made).toMatchObject({ code: 0 });
    const spec: BoxSpec = {
      image: found.image,
      worktree: process.cwd(),
      readOnly: [],
      env: {},
      proxy: "http://factory-egress-canary:3128",
      network,
      labels: { project: "canary", ticket: "none" },
    };
    const started = await found.box.start(spec);
    if (started.kind !== "started") throw new Error(started.reason);
    const run = (argv: readonly [string, ...string[]]) =>
      found.box.run({ session: started.session, command: { argv, stdin: { kind: "none" }, timeoutSeconds: 120 } });
    const home = await run(["df", "--output=size", "-m", "/home/box"]);
    const grow = await run(["node", "-e", "const a = []; for (;;) a.push(Buffer.alloc(1 << 20, 1));"]);
    await found.box.stop(started.session);
    expect(home).toMatchObject({ kind: "exited", code: 0, stdout: expect.stringMatching(/\b64\b/) });
    expect(grow).toEqual({ kind: "oomKilled" });
  });

  it("removes a labelled box whose run is gone, and leaves a box whose run is alive and a container with no label", async (ctx) => {
    const found = await opened(process.env.FACTORY_TEST_BOX_IMAGE ?? "");
    if (found.kind === "skip") {
      ctx.skip(found.why);
    }
    if (found.kind !== "ready") return;
    expect(await dockerCli(["network", "create", "--internal", network])).toMatchObject({ code: 0 });
    const made = await threeContainers(found);
    const lines: string[] = [];
    await removeOrphans({ docker, alive: liveRun, log: (l) => lines.push(l) });
    const after = { gone: await there(made.gone), alive: await there(made.alive.id), plain: await there(made.plain) };
    await found.box.stop(made.alive);
    await dockerCli(["rm", "--force", made.plain]);
    expect(after).toEqual({ gone: false, alive: true, plain: true });
    expect(lines).toContainEqual(expect.stringContaining(`removed the orphan runner ${made.gone}`));
  });
});

const there = async (name: string): Promise<boolean> =>
  (await dockerCli(["inspect", "--format", "{{.Name}}", name])).code === 0;

type Three = { readonly gone: string; readonly alive: Session; readonly plain: string };

async function threeContainers(found: Extract<Opened, { kind: "ready" }>): Promise<Three> {
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  const orphaned = vmBox({
    docker: hostDocker(host, runProcess),
    image: found.image.ref,
    owner: OWNER,
    runId: async () => `${dead.stdout}:gone`,
  });
  const spec: BoxSpec = {
    image: found.image,
    worktree: process.cwd(),
    readOnly: [],
    env: {},
    proxy: "http://factory-egress-canary:3128",
    network,
    labels: { project: "canary", ticket: "none" },
  };
  const gone = await orphaned.start(spec);
  const alive = await found.box.start(spec);
  const plain = `factory-canary-plain-${randomUUID().slice(0, 8)}`;
  await dockerCli(["create", "--name", plain, found.image.ref]);
  if (gone.kind !== "started" || alive.kind !== "started") throw new Error("a box did not start");
  return { gone: gone.session.id, alive: alive.session, plain };
}
