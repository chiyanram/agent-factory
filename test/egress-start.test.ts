import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Call, Exit, Runner } from "../src/core/forge/api.js";
import type { PinnedImage } from "../src/core/box/types.js";
import {
  configHash,
  egressNames,
  openEgress,
  planNetwork,
  planProxy,
  PROXY_FORMAT,
  readNetwork,
  readProxy,
  startEgress,
  upstreamOf,
} from "../src/core/egress/index.js";
import { tempDir } from "./temp.js";

const IMAGE: PinnedImage = { kind: "pinned", ref: `ubuntu/squid@sha256:${"b".repeat(64)}` };
const OK: Exit = { code: 0, stdout: "", stderr: "" };
const NAMES = egressNames("ledger");
const NO_NETWORK: Exit = { code: 1, stdout: "", stderr: "Error response from daemon: network factory-int not found" };
const NO_PROXY: Exit = {
  code: 1,
  stdout: "",
  stderr: "Error response from daemon: No such container: factory-egress-ledger",
};
const HASH = "a".repeat(64);
const start = (docker: { run: Runner; bin: string; env: NodeJS.ProcessEnv }, confFile = "/c") =>
  startEgress({ docker, image: IMAGE, confFile, hash: HASH, names: NAMES });

function fallback(first: string): Exit {
  const absent: Readonly<Record<string, Exit>> = { "container inspect": NO_PROXY, "network inspect": NO_NETWORK };
  return absent[first] ?? OK;
}

function fakeDocker(answers: Readonly<Record<string, Exit>>): {
  readonly calls: Call[];
  readonly docker: { run: Runner; bin: string; env: NodeJS.ProcessEnv };
} {
  const calls: Call[] = [];
  const run: Runner = async (c) => {
    calls.push(c);
    const first = c.args.slice(0, 2).join(" ");
    const keys = [`${first} ${c.args.at(-1) ?? ""}`, first, c.args[0] ?? ""];
    const hit = keys.map((k) => answers[k]).find((e) => e !== undefined);
    return hit ?? fallback(first);
  };
  return { calls, docker: { run, bin: "docker", env: {} } };
}

const argv = (calls: readonly Call[]): string[] => calls.map((c) => c.args.join(" "));

describe("planNetwork", () => {
  it("creates a missing network and keeps one that matches", () => {
    expect(planNetwork({ name: "n", state: { kind: "absent" }, internal: true })).toEqual({ kind: "create" });
    expect(planNetwork({ name: "n", state: { kind: "present", internal: true }, internal: true })).toEqual({
      kind: "keep",
    });
  });

  it("refuses an internal network that is not --internal, so no box joins an open network", () => {
    expect(planNetwork({ name: "factory-int", state: { kind: "present", internal: false }, internal: true })).toEqual({
      kind: "refused",
      reason: expect.stringContaining("docker network rm factory-int"),
    });
  });
});

describe("readNetwork", () => {
  it("reads internal true and false", () => {
    expect(readNetwork({ code: 0, stdout: "true\n", stderr: "" })).toEqual({ kind: "present", internal: true });
    expect(readNetwork({ code: 0, stdout: "false\n", stderr: "" })).toEqual({ kind: "present", internal: false });
  });

  it("reads a missing network as absent, from docker and from podman wording", () => {
    expect(readNetwork(NO_NETWORK)).toEqual({ kind: "absent" });
    expect(readNetwork({ code: 1, stdout: "", stderr: "Error: No such network: factory-int" })).toEqual({
      kind: "absent",
    });
  });

  it("never reads a broken docker as a network to create", () => {
    expect(readNetwork({ code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" }).kind).toBe("failed");
  });
});

describe("startEgress", () => {
  it("creates both networks, then a fresh proxy on both, with the config copied in", async () => {
    const fake = fakeDocker({
      "network inspect factory-int-ledger": NO_NETWORK,
      "network inspect factory-ext": NO_NETWORK,
    });
    const started = await start(fake.docker, "/h/egress/squid.conf");
    expect(started).toEqual({
      kind: "started",
      proxy: { host: "factory-egress-ledger", port: 3128 },
      network: "factory-int-ledger",
    });
    expect(argv(fake.calls)).toEqual([
      "network inspect --format {{.Internal}} factory-int-ledger",
      "network create --internal factory-int-ledger",
      "network inspect --format {{.Internal}} factory-ext",
      "network create factory-ext",
      `container inspect --format ${PROXY_FORMAT} factory-egress-ledger`,
      "rm --force factory-egress-ledger",
      `create --name factory-egress-ledger --label factory.egress.hash=${HASH} --network factory-ext --restart unless-stopped ${IMAGE.ref}`,
      "cp /h/egress/squid.conf factory-egress-ledger:/etc/squid/squid.conf",
      "network connect factory-int-ledger factory-egress-ledger",
      "start factory-egress-ledger",
    ]);
  });

  it("keeps networks that exist and are right", async () => {
    const fake = fakeDocker({
      "network inspect factory-int-ledger": { code: 0, stdout: "true\n", stderr: "" },
      "network inspect factory-ext": { code: 0, stdout: "false\n", stderr: "" },
    });
    expect((await start(fake.docker)).kind).toBe("started");
    expect(argv(fake.calls).filter((a) => a.startsWith("network create"))).toEqual([]);
  });

  it("stops at an internal network that is open, and starts no proxy", async () => {
    const fake = fakeDocker({ "network inspect factory-int-ledger": { code: 0, stdout: "false\n", stderr: "" } });
    const started = await start(fake.docker);
    expect(started.kind).toBe("failed");
    expect(argv(fake.calls)).toEqual(["network inspect --format {{.Internal}} factory-int-ledger"]);
  });

  it("goes on when there was no old proxy to remove", async () => {
    const fake = fakeDocker({
      "rm --force factory-egress-ledger": {
        code: 1,
        stdout: "",
        stderr: "Error response from daemon: No such container: factory-egress-ledger",
      },
    });
    expect((await start(fake.docker)).kind).toBe("started");
  });

  it("stops at the first failed step and names it", async () => {
    const fake = fakeDocker({ cp: { code: 1, stdout: "", stderr: "no such file" } });
    expect(await start(fake.docker)).toEqual({
      kind: "failed",
      reason: "docker cp /c: no such file",
    });
    expect(argv(fake.calls).some((a) => a.startsWith("start"))).toBe(false);
  });
});

type Container = { id: number; running: boolean; label: string; networks: Set<string> };

function dockerHost(): {
  readonly calls: Call[];
  readonly docker: { run: Runner; bin: string; env: NodeJS.ProcessEnv };
  readonly proxy: (name: string) => Container | undefined;
  readonly stop: (name: string) => void;
  readonly leave: (name: string, network: string) => void;
} {
  const calls: Call[] = [];
  const networks = new Map<string, boolean>();
  const containers = new Map<string, Container>();
  let ids = 0;
  const no = (what: string): Exit => ({ code: 1, stdout: "", stderr: `Error response from daemon: No such ${what}` });
  const ok = (stdout = ""): Exit => ({ code: 0, stdout, stderr: "" });
  const shown = (c: Container) => `${c.running}|${c.label}|${[...c.networks].map((n) => `${n} `).join("")}\n`;
  const ops: Record<string, (a: readonly string[]) => Exit> = {
    "network inspect": (a) => {
      const internal = networks.get(a.at(-1) ?? "");
      return internal === undefined ? no("network") : ok(`${internal}\n`);
    },
    "network create": (a) => {
      networks.set(a.at(-1) ?? "", a.includes("--internal"));
      return ok();
    },
    "network connect": (a) => {
      containers.get(a[3] ?? "")?.networks.add(a[2] ?? "");
      return ok();
    },
    "container inspect": (a) => {
      const c = containers.get(a.at(-1) ?? "");
      return c === undefined ? no("container") : ok(shown(c));
    },
    rm: (a) => (containers.delete(a.at(-1) ?? "") ? ok() : no("container")),
    create: (a) => {
      ids += 1;
      const label = (a[a.indexOf("--label") + 1] ?? "").split("=")[1] ?? "";
      containers.set(a[a.indexOf("--name") + 1] ?? "", {
        id: ids,
        running: false,
        label,
        networks: new Set([a[a.indexOf("--network") + 1] ?? ""]),
      });
      return ok();
    },
    cp: () => ok(),
    start: (a) => {
      const c = containers.get(a.at(-1) ?? "");
      if (c !== undefined) c.running = true;
      return c === undefined ? no("container") : ok();
    },
  };
  const run: Runner = async (c) => {
    calls.push(c);
    const op = ops[c.args.slice(0, 2).join(" ")] ?? ops[c.args[0] ?? ""];
    return op === undefined ? no("command") : op(c.args);
  };
  return {
    calls,
    docker: { run, bin: "docker", env: {} },
    proxy: (name) => containers.get(name),
    stop: (name) => {
      const c = containers.get(name);
      if (c !== undefined) c.running = false;
    },
    leave: (name, network) => containers.get(name)?.networks.delete(network),
  };
}

describe("a box start under a running box", () => {
  let dir = "";
  beforeEach(() => {
    dir = tempDir("egress-");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const open = (host: ReturnType<typeof dockerHost>, allowlist: readonly string[], image = IMAGE) =>
    openEgress({
      project: "ledger",
      allowlist,
      gitHosts: [],
      upstream: { kind: "none" },
      image,
      dir,
      docker: host.docker,
    });
  const changes = (calls: readonly Call[]) =>
    argv(calls).filter((a) => /^(rm|create|cp|start|stop|restart|network connect|network disconnect) /.test(a));

  it("leaves the first box's proxy alone when a second box of the project starts", async () => {
    const host = dockerHost();
    expect((await open(host, ["api.anthropic.com"])).kind).toBe("started");
    const first = host.proxy("factory-egress-ledger");
    expect(first).toMatchObject({ running: true, networks: new Set(["factory-ext", "factory-int-ledger"]) });
    const before = host.calls.length;
    expect(await open(host, ["api.anthropic.com"])).toEqual({
      kind: "started",
      proxy: { host: "factory-egress-ledger", port: 3128 },
      network: "factory-int-ledger",
    });
    expect(changes(host.calls.slice(before))).toEqual([]);
    expect(host.proxy("factory-egress-ledger")?.id).toBe(first?.id);
  });

  it("starts the proxy again when the allowlist changed, with the new config's hash on it", async () => {
    const host = dockerHost();
    await open(host, ["api.anthropic.com"]);
    const first = host.proxy("factory-egress-ledger");
    expect(await open(host, ["api.anthropic.com", ".docker.io"])).toMatchObject({ kind: "started" });
    const second = host.proxy("factory-egress-ledger");
    expect(second?.id).not.toBe(first?.id);
    expect(second?.label).not.toBe(first?.label);
    expect(second).toMatchObject({ running: true, networks: new Set(["factory-ext", "factory-int-ledger"]) });
  });

  it("starts the proxy again when its image changed", async () => {
    const host = dockerHost();
    await open(host, ["api.anthropic.com"]);
    const first = host.proxy("factory-egress-ledger")?.id;
    await open(host, ["api.anthropic.com"], { kind: "pinned", ref: `ubuntu/squid@sha256:${"c".repeat(64)}` });
    expect(host.proxy("factory-egress-ledger")?.id).not.toBe(first);
  });

  it("starts a stopped proxy afresh", async () => {
    const host = dockerHost();
    await open(host, ["api.anthropic.com"]);
    host.stop("factory-egress-ledger");
    const stopped = host.proxy("factory-egress-ledger");
    await open(host, ["api.anthropic.com"]);
    const now = host.proxy("factory-egress-ledger");
    expect(now).toMatchObject({ running: true });
    expect(now?.id).not.toBe(stopped?.id);
  });

  it("starts a proxy that left the internal network afresh, on both networks", async () => {
    const host = dockerHost();
    await open(host, ["api.anthropic.com"]);
    host.leave("factory-egress-ledger", "factory-int-ledger");
    const off = host.proxy("factory-egress-ledger");
    await open(host, ["api.anthropic.com"]);
    const now = host.proxy("factory-egress-ledger");
    expect(now?.id).not.toBe(off?.id);
    expect(now).toMatchObject({ networks: new Set(["factory-ext", "factory-int-ledger"]) });
  });

  it("never reads a broken docker as a missing proxy, so it removes nothing", async () => {
    const fake = fakeDocker({
      "network inspect factory-int-ledger": { code: 0, stdout: "true\n", stderr: "" },
      "network inspect factory-ext": { code: 0, stdout: "false\n", stderr: "" },
      "container inspect factory-egress-ledger": { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" },
    });
    expect(await start(fake.docker)).toEqual({
      kind: "failed",
      reason: "docker container inspect: Cannot connect to the Docker daemon",
    });
    expect(changes(fake.calls)).toEqual([]);
  });
});

describe("readProxy and planProxy", () => {
  const want = { hash: HASH, networks: ["factory-ext", "factory-int-ledger"] };

  it("reads a running proxy's hash label and networks", () => {
    expect(readProxy({ code: 0, stdout: `true|${HASH}|factory-ext factory-int-ledger \n`, stderr: "" })).toEqual({
      kind: "present",
      running: true,
      hash: HASH,
      networks: ["factory-ext", "factory-int-ledger"],
    });
    expect(readProxy(NO_PROXY)).toEqual({ kind: "absent" });
    expect(readProxy({ code: 1, stdout: "", stderr: "Error: no such object: factory-egress-ledger" })).toEqual({
      kind: "absent",
    });
  });

  it("keeps only a running proxy with this config's hash on both networks", () => {
    const running = { kind: "present", running: true, ...want } as const;
    expect(planProxy({ state: running, ...want })).toBe("keep");
    expect(planProxy({ state: { kind: "absent" }, ...want })).toBe("replace");
    expect(planProxy({ state: { ...running, running: false }, ...want })).toBe("replace");
    expect(planProxy({ state: { ...running, hash: "b".repeat(64) }, ...want })).toBe("replace");
    expect(planProxy({ state: { ...running, hash: "" }, ...want })).toBe("replace");
    expect(planProxy({ state: { ...running, networks: ["factory-ext"] }, ...want })).toBe("replace");
  });

  it("hashes the rendered config and the image, so either change starts a new proxy", () => {
    const base = configHash({ image: IMAGE, conf: "http_port 3128\n" });
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(configHash({ image: IMAGE, conf: "http_port 3128\n" })).toBe(base);
    expect(configHash({ image: IMAGE, conf: "http_port 3129\n" })).not.toBe(base);
    expect(configHash({ image: { kind: "pinned", ref: "other@sha256:1" }, conf: "http_port 3128\n" })).not.toBe(base);
  });
});

describe("openEgress", () => {
  let dir = "";
  beforeEach(() => {
    dir = tempDir("egress-");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes the config from the allowlist and starts the proxy with it", async () => {
    const fake = fakeDocker({});
    const started = await openEgress({
      project: "ledger",
      allowlist: ["api.anthropic.com"],
      gitHosts: [],
      upstream: { kind: "none" },
      image: IMAGE,
      dir: join(dir, "egress"),
      docker: fake.docker,
    });
    expect(started.kind).toBe("started");
    expect(readFileSync(join(dir, "egress", "ledger", "squid.conf"), "utf8")).toContain(
      "acl allowed dstdomain -n api.anthropic.com\n",
    );
    expect(argv(fake.calls)).toContain(
      `cp ${join(dir, "egress", "ledger", "squid.conf")} factory-egress-ledger:/etc/squid/squid.conf`,
    );
  });

  it("refuses a bad allowlist before it calls docker", async () => {
    const fake = fakeDocker({});
    const started = await openEgress({
      project: "ledger",
      allowlist: ["*.evil.com"],
      gitHosts: [],
      upstream: { kind: "none" },
      image: IMAGE,
      dir,
      docker: fake.docker,
    });
    expect(started.kind).toBe("failed");
    expect(fake.calls).toEqual([]);
  });

  it("refuses the project's own git host, named by the caller, before it calls docker", async () => {
    const fake = fakeDocker({});
    const started = await openEgress({
      project: "ledger",
      allowlist: ["api.anthropic.com", "gitlab.corp.example"],
      gitHosts: ["gitlab.corp.example"],
      upstream: { kind: "none" },
      image: IMAGE,
      dir,
      docker: fake.docker,
    });
    expect(started).toEqual({ kind: "failed", reason: expect.stringContaining('"gitlab.corp.example" is a git host') });
    expect(fake.calls).toEqual([]);
  });
});

describe("egressNames", () => {
  it("gives each project its own proxy and internal network, so no pass swaps another project's allowlist", () => {
    expect(egressNames("ledger")).toEqual({ proxy: "factory-egress-ledger", network: "factory-int-ledger" });
    expect(egressNames("app2")).not.toEqual(egressNames("ledger"));
  });
});

describe("openEgress for two projects", () => {
  let dir = "";
  beforeEach(() => {
    dir = tempDir("egress-");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps each project's config in its own file, so one project's list never reaches the other's proxy", async () => {
    const open = (project: string, host: string) =>
      openEgress({
        project,
        allowlist: [host],
        gitHosts: [],
        upstream: { kind: "none" },
        image: IMAGE,
        dir,
        docker: fakeDocker({}).docker,
      });
    await open("ledger", "ledger.example.com");
    await open("app2", "app2.example.com");
    expect(readFileSync(join(dir, "ledger", "squid.conf"), "utf8")).not.toContain("app2.example.com");
    expect(readFileSync(join(dir, "app2", "squid.conf"), "utf8")).not.toContain("ledger.example.com");
  });
});

describe("upstreamOf", () => {
  it("goes direct when FACTORY_UPSTREAM_PROXY is unset or empty", () => {
    expect(upstreamOf({})).toEqual({ kind: "none" });
    expect(upstreamOf({ FACTORY_UPSTREAM_PROXY: " " })).toEqual({ kind: "none" });
  });

  it("reads host:port", () => {
    expect(upstreamOf({ FACTORY_UPSTREAM_PROXY: "proxy.corp.example:8080" })).toEqual({
      kind: "proxy",
      host: "proxy.corp.example",
      port: 8080,
    });
  });

  it("refuses a scheme, a user, a missing port and a port out of range", () => {
    for (const set of ["http://proxy:8080", "user:pw@proxy:8080", "proxy", "proxy:0", "proxy:70000", "pro xy:80"]) {
      expect(upstreamOf({ FACTORY_UPSTREAM_PROXY: set }).kind).toBe("refused");
    }
  });
});
