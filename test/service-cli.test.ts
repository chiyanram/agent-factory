import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { runCli } from "../src/app.js";
import type { Io } from "../src/cli-common.js";
import { loopFile } from "../src/core/dispatch/orchestrator-loop.js";
import { takeLock } from "../src/core/lock.js";
import { runSettings } from "../src/core/project.js";
import { serviceCheck, serviceCommand, serviceLines } from "../src/service-cli.js";
import { tempDir } from "./temp.js";

type Ran = { readonly bin: string; readonly args: readonly string[] };
type Answer = { readonly code: number; readonly stdout: string; readonly stderr: string };
type Host = {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly answer?: (call: Ran) => Answer;
};

const SELF = { node: "/opt/node/bin/node", cli: "/opt/agent-factory/dist/cli.js" };
const OK: Answer = { code: 0, stdout: "", stderr: "" };
const UID = 1000;

let root = "";
let paused: number[] = [];
let home = "";
let userHome = "";
let ran: Ran[] = [];
let out = "";
let err = "";

function lingerIs(said: string): (call: Ran) => Answer {
  return (call) => (call.bin === "loginctl" ? { ...OK, stdout: `${said}\n` } : OK);
}

function io(host: Host = {}): Io {
  const answer = host.answer ?? lingerIs("yes");
  return {
    env: { FACTORY_HOME: home, HOME: userHome, PATH: "/opt/node/bin:/usr/bin", ...host.env },
    out: (text) => (out += text),
    err: (text) => (err += text),
    readSecret: async () => "",
    readStdin: async () => "",
    system: {
      platform: host.platform ?? "linux",
      uid: UID,
      gid: UID,
      run: async (call) => {
        ran.push({ bin: call.bin, args: call.args });
        return answer({ bin: call.bin, args: call.args });
      },
      interactive: async () => 0,
      background: async () => ({ kind: "ok", value: 1 }),
      agent: async () => ({ code: 1, stdout: "", stderr: "" }),
    },
  };
}

function service(words: readonly string[], host: Host = {}): Promise<number> {
  const pause = async (ms: number) => paused.push(ms);
  return serviceCommand({ positionals: ["service", ...words], io: io(host), userHome, self: SELF, pause });
}

type Loaded = { held: boolean; prints?: number };

const NOT_FOUND: Answer = { code: 113, stdout: "", stderr: "Could not find service" };

function bootstrapped(loaded: Loaded): Answer {
  loaded.held = existsSync(plist());
  return loaded.held ? OK : { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
}

function printed(loaded: Loaded): Answer {
  loaded.prints = (loaded.prints ?? 0) - 1;
  return loaded.held && loaded.prints >= 0 ? OK : NOT_FOUND;
}

function launchd(loaded: Loaded): (call: Ran) => Answer {
  const answers: Readonly<Record<string, () => Answer>> = {
    bootstrap: () => bootstrapped(loaded),
    [`print gui/${UID}/dev.agent-factory.ledger`]: () => printed(loaded),
  };
  return (call) => (answers[call.args.join(" ")] ?? answers[call.args[0] ?? ""] ?? (() => OK))();
}

function project(name: string, settings: object = {}): void {
  mkdirSync(join(home, "projects"), { recursive: true });
  writeFileSync(join(home, "projects", `${name}.json`), JSON.stringify(settings));
}

function commands(): readonly string[] {
  return ran.map((call) => [call.bin, ...call.args].join(" "));
}

const unit = (): string => join(userHome, ".config", "systemd", "user", "agent-factory-ledger.service");
const plist = (): string => join(userHome, "Library", "LaunchAgents", "dev.agent-factory.ledger.plist");

beforeEach(() => {
  root = tempDir("factory-service-");
  home = join(root, "factory");
  userHome = join(root, "user");
  mkdirSync(home);
  mkdirSync(userHome);
  ran = [];
  paused = [];
  out = "";
  err = "";
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("setup service installs a project's orchestrator loop as a service of the user", () => {
  it("writes the systemd user unit, private to the user, then reloads, enables and restarts it", async () => {
    project("ledger", { poll: { minutes: 7 } });

    expect(await service(["ledger"])).toBe(0);

    const text = readFileSync(unit(), "utf8");
    expect(text).toContain('ExecStart="/opt/node/bin/node" "/opt/agent-factory/dist/cli.js" dispatch ledger --service');
    expect(text).toContain(`Environment="FACTORY_HOME=${home}"`);
    expect(text).toContain('Environment="PATH=/opt/node/bin:/usr/bin"');
    expect(text).toContain("RestartSec=420");
    expect(statSync(unit()).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, "runs", "ledger")).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, "runs", "ledger", "loop.log")).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(unit())).mode & 0o777).toBe(0o700);
    expect(commands()).toEqual([
      "systemctl --user show-environment",
      "systemctl --user daemon-reload",
      "systemctl --user enable agent-factory-ledger.service",
      "systemctl --user restart agent-factory-ledger.service",
      `loginctl show-user ${UID} --property=Linger --value`,
    ]);
    expect(out).toContain(`installed the service for ledger: ${unit()}`);
    expect(out).toContain(join(home, "runs", "ledger", "loop.log"));
    expect(err).toBe("");
  });

  it("run again rewrites the unit from the settings as they are now and restarts the service", async () => {
    project("ledger", { poll: { minutes: 7 } });
    await service(["ledger"]);
    project("ledger", { poll: { minutes: 9 } });
    chmodSync(unit(), 0o644);
    ran = [];

    expect(await service(["ledger"])).toBe(0);

    expect(readFileSync(unit(), "utf8")).toContain("RestartSec=540");
    expect(statSync(unit()).mode & 0o777).toBe(0o600);
    expect(commands()).toContain("systemctl --user restart agent-factory-ledger.service");
  });

  it("on macOS writes the LaunchAgent, waits until the one before it is gone, and loads it", async () => {
    project("ledger");
    const loaded = { held: true, prints: 2 };

    expect(await service(["ledger"], { platform: "darwin", answer: launchd(loaded) })).toBe(0);

    expect(readFileSync(plist(), "utf8")).toContain("<string>dev.agent-factory.ledger</string>");
    expect(commands()).toEqual([
      `launchctl print gui/${UID}`,
      `launchctl bootout gui/${UID}/dev.agent-factory.ledger`,
      `launchctl print gui/${UID}/dev.agent-factory.ledger`,
      `launchctl print gui/${UID}/dev.agent-factory.ledger`,
      `launchctl print gui/${UID}/dev.agent-factory.ledger`,
      `launchctl bootstrap gui/${UID} ${plist()}`,
    ]);
    expect(paused).toEqual([250, 250]);
    expect(loaded.held).toBe(true);
    expect(err).toBe("");
  });

  it("on macOS does not load the new agent while launchd still holds the old one, and says the unit is written", async () => {
    project("ledger");
    const answer = (call: Ran): Answer => (call.args[0] === "bootstrap" ? { code: 5, stdout: "", stderr: "" } : OK);

    expect(await service(["ledger"], { platform: "darwin", answer })).toBe(1);

    expect(commands().filter((command) => command.includes("bootstrap"))).toEqual([]);
    expect(paused).toHaveLength(20);
    expect(err).toContain(`launchd still holds gui/${UID}/dev.agent-factory.ledger after \`launchctl bootout\``);
    expect(err).toContain(`the unit is written (${plist()}) and may not be running`);
  });

  it("on macOS says so when launchd will not load the agent", async () => {
    project("ledger");
    const answer = (call: Ran): Answer =>
      call.args[0] === "bootstrap"
        ? { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" }
        : call.args[0] === "print" && call.args[1]?.endsWith(".ledger") === true
          ? { code: 113, stdout: "", stderr: "" }
          : OK;

    expect(await service(["ledger"], { platform: "darwin", answer })).toBe(1);

    expect(err).toContain("`launchctl bootstrap");
    expect(err).toContain("Bootstrap failed: 5: Input/output error");
  });

  it("names each setting only the installing shell holds, with its key, and writes the unit without it", async () => {
    project("ledger");
    const env = { FACTORY_POLL_MINUTES: "9", NODE_EXTRA_CA_CERTS: "/etc/corp-ca.pem", FACTORY_GH: "/opt/gh" };

    expect(await service(["ledger"], { env })).toBe(0);

    const text = readFileSync(unit(), "utf8");
    expect(text).toContain("RestartSec=300");
    expect(text).not.toContain("FACTORY_POLL_MINUTES");
    expect(err).toContain(
      "the service does not see: FACTORY_POLL_MINUTES (key poll.minutes), NODE_EXTRA_CA_CERTS (key egress.caCerts); put each key in the project file: agent-factory config set ledger <key> <value>",
    );
    expect(err).toContain(
      "set in this shell with no settings key, so the service does not get: FACTORY_GH; a drop-in can hold one: systemctl --user edit agent-factory-ledger.service",
    );
  });

  it("names the shell's settings even when they do not resolve together", async () => {
    project("ledger", { caps: { liveRuns: 2 } });

    const env = { FACTORY_MAX_RUNS: "9", FACTORY_DRY_RUN: "1" };
    const shell = await runSettings({ home, project: "ledger", env: { FACTORY_HOME: home, ...env } });
    expect(shell.kind).toBe("failed");

    expect(await service(["ledger"], { env })).toBe(0);

    expect(err).toContain("FACTORY_DRY_RUN (key dryRun), FACTORY_MAX_RUNS (key caps.liveRuns)");
  });

  it("refuses a path that holds a line break, and writes nothing", async () => {
    project("ledger");

    expect(await service(["ledger"], { env: { PATH: "/usr/bin\n/bin" } })).toBe(1);

    expect(err).toContain("a control character");
    expect(existsSync(unit())).toBe(false);
  });

  it("says so when the unit that was there ran the project for another factory home", async () => {
    project("ledger");
    mkdirSync(dirname(unit()), { recursive: true });
    writeFileSync(unit(), '[Service]\nEnvironment="FACTORY_HOME=/elsewhere"\n');

    expect(await service(["ledger"])).toBe(0);

    expect(err).toContain("the unit that was there ran ledger for another factory home; this one replaced it");
  });

  it("does not name a variable whose value a settings file already gives the service", async () => {
    project("ledger", { poll: { minutes: 9 } });

    expect(await service(["ledger"], { env: { FACTORY_POLL_MINUTES: "9" } })).toBe(0);

    expect(err).toBe("");
  });

  it("with lingering off says the service stops at logout and prints the command for a person with sudo, running none", async () => {
    project("ledger");

    expect(await service(["ledger"], { answer: lingerIs("no") })).toBe(0);

    expect(err).toContain("lingering is off for this user");
    expect(err).toContain(`sudo loginctl enable-linger ${UID}`);
    expect(ran.map((call) => call.bin).filter((bin) => bin !== "systemctl" && bin !== "loginctl")).toEqual([]);
  });

  it("says nothing of lingering when loginctl cannot tell", async () => {
    project("ledger");
    const answer = (call: Ran): Answer =>
      call.bin === "loginctl" ? { code: 1, stdout: "no\n", stderr: "no bus" } : OK;

    expect(await service(["ledger"], { answer })).toBe(0);

    expect(err).toBe("");
  });

  it.each([["daemon-reload"], ["enable"], ["restart"]])(
    "says the unit is written and may not be running when `systemctl --user %s` fails",
    async (verb) => {
      project("ledger");
      const answer = (call: Ran): Answer =>
        call.args[1] === verb ? { code: 1, stdout: "", stderr: "Failed to do it\n" } : OK;

      expect(await service(["ledger"], { answer })).toBe(1);

      expect(err).toContain(`agent-factory setup service: failed: \`systemctl --user ${verb}`);
      expect(err).toContain("Failed to do it");
      expect(err).toContain(`the unit is written (${unit()}) and may not be running`);
      expect(err).toContain("agent-factory setup service ledger remove");
      const after = commands().slice(commands().findIndex((command) => command.includes(verb)) + 1);
      expect(after.filter((command) => command.startsWith("systemctl"))).toEqual([]);
    },
  );

  it("writes the unit before it asks systemd to load it", async () => {
    project("ledger");
    const answer = (call: Ran): Answer =>
      call.args[1] === "daemon-reload" && !existsSync(unit()) ? { code: 1, stdout: "", stderr: "no unit" } : OK;

    expect(await service(["ledger"], { answer })).toBe(0);
  });

  it("refuses, and starts nothing, when the unit cannot be written", async () => {
    project("ledger");
    mkdirSync(dirname(unit()), { recursive: true });
    mkdirSync(unit());

    expect(await service(["ledger"])).toBe(1);

    expect(err).toContain("agent-factory setup service: refused: cannot write the unit");
    expect(commands()).toEqual(["systemctl --user show-environment"]);
  });
});

describe("setup service refuses before it writes", () => {
  it.each([
    [["../ledger"], {}, "is not a plain project name"],
    [["ledger"], { platform: "win32" as const }, "systemd on Linux or launchd on macOS, not on win32"],
    [["ledger"], { env: { FACTORY_HOME: "relative" } }, "FACTORY_HOME must be an absolute path"],
    [["ghost"], {}, `no project file`],
  ])("%j on %j: %s", async (words, host, reason) => {
    project("ledger");

    expect(await service(words, host)).toBe(1);

    expect(err).toContain(`agent-factory setup service: refused: `);
    expect(err).toContain(reason);
    expect(existsSync(join(userHome, ".config"))).toBe(false);
    expect(commands().filter((command) => !command.endsWith("show-environment"))).toEqual([]);
  });

  it("a user whose service manager does not answer", async () => {
    project("ledger");
    const answer = (): Answer => ({ code: 1, stdout: "", stderr: "Failed to connect to bus: No medium found\n" });

    expect(await service(["ledger"], { answer })).toBe(1);

    expect(err).toContain("the service manager does not answer for this user");
    expect(err).toContain("Failed to connect to bus: No medium found");
    expect(existsSync(unit())).toBe(false);
    expect(commands()).toEqual(["systemctl --user show-environment"]);
  });

  it("a settings file the loop itself would refuse", async () => {
    project("ledger", { poll: { minutes: "often" } });

    expect(await service(["ledger"])).toBe(1);

    expect(err).toContain("agent-factory setup service: refused: ");
    expect(existsSync(unit())).toBe(false);
  });

  it.each([[[]], [["ledger", "stop"]], [["ledger", "remove", "now"]]])(
    "the shape %j gets the usage line and exit 64",
    async (words) => {
      expect(await service(words)).toBe(64);

      expect(err).toBe("usage: agent-factory setup service <project>|door-discord [remove]\n");
      expect(ran).toEqual([]);
    },
  );
});

describe("setup service <project> remove", () => {
  it("stops and disables the service, then removes the unit and has systemd forget it", async () => {
    project("ledger");
    await service(["ledger"]);
    ran = [];
    const answer = (call: Ran): Answer =>
      call.args[1] === "disable" && !existsSync(unit()) ? { code: 1, stdout: "", stderr: "no unit" } : OK;

    expect(await service(["ledger", "remove"], { answer })).toBe(0);

    expect(existsSync(unit())).toBe(false);
    expect(commands()).toEqual([
      "systemctl --user show-environment",
      "systemctl --user disable --now agent-factory-ledger.service",
      "systemctl --user daemon-reload",
    ]);
    expect(out).toContain(`removed the service for ledger: ${unit()}`);
  });

  it("keeps the unit and fails when the service manager does not answer or cannot stop it", async () => {
    project("ledger");
    await service(["ledger"]);
    for (const failing of ["show-environment", "disable"]) {
      ran = [];
      out = "";
      err = "";
      const answer = (call: Ran): Answer =>
        call.args[1] === failing ? { code: 1, stdout: "", stderr: "Failed to connect to bus" } : OK;

      expect(await service(["ledger", "remove"], { answer })).toBe(1);

      expect(existsSync(unit())).toBe(true);
      expect(out).toBe("");
      expect(err).toContain("Failed to connect to bus");
      expect(err).toContain(`the unit stays (${unit()})`);
    }
  });

  it("on macOS unloads the agent, waits until it is gone, and removes the plist", async () => {
    project("ledger");
    const loaded = { held: false };
    await service(["ledger"], { platform: "darwin", answer: launchd(loaded) });
    ran = [];
    loaded.held = true;
    Object.assign(loaded, { prints: 1 });

    expect(await service(["ledger", "remove"], { platform: "darwin", answer: launchd(loaded) })).toBe(0);

    expect(existsSync(plist())).toBe(false);
    expect(commands()).toEqual([
      `launchctl print gui/${UID}`,
      `launchctl bootout gui/${UID}/dev.agent-factory.ledger`,
      `launchctl print gui/${UID}/dev.agent-factory.ledger`,
      `launchctl print gui/${UID}/dev.agent-factory.ledger`,
    ]);
  });

  it("on macOS keeps the plist when launchd still holds the agent", async () => {
    project("ledger");
    await service(["ledger"], { platform: "darwin", answer: launchd({ held: false }) });

    expect(await service(["ledger", "remove"], { platform: "darwin" })).toBe(1);

    expect(existsSync(plist())).toBe(true);
    expect(err).toContain("launchd still holds");
  });

  it("with none installed says so, runs nothing and exits 0", async () => {
    expect(await service(["ledger", "remove"])).toBe(0);

    expect(out).toBe("no service is installed for ledger\n");
    expect(ran).toEqual([]);
  });
});

describe("setup status shows each installed service", () => {
  it("has no line when no service is installed", async () => {
    expect(await serviceLines(io(), userHome)).toEqual([]);
    expect(ran).toEqual([]);
  });

  it("says whether each one's loop is running, read from the loop's own lock, and whether lingering is on", async () => {
    project("ledger");
    project("atlas");
    await service(["ledger"]);
    await service(["atlas"]);
    await takeLock(loopFile(home, "ledger"));

    expect(await serviceLines(io({ answer: lingerIs("no") }), userHome)).toEqual([
      "service atlas: installed; its loop is not running",
      `service ledger: installed; its loop is running (pid ${process.pid})`,
      `service: lingering is off for this user, so its services stop at logout and do not start at boot; a person with sudo runs: sudo loginctl enable-linger ${UID}`,
    ]);
    expect((await serviceLines(io({ answer: lingerIs("yes") }), userHome)).at(-1)).toBe(
      "service: lingering is on for this user, so its services start at boot",
    );
    const unsure = (): Answer => ({ code: 1, stdout: "no\n", stderr: "" });
    expect((await serviceLines(io({ answer: unsure }), userHome)).at(-1)).toBe(
      "service: loginctl did not say whether lingering is on for this user",
    );
  });

  it("reads no lock for a unit that serves another factory home", async () => {
    project("ledger");
    await service(["ledger"]);
    await takeLock(loopFile(home, "ledger"));
    const elsewhere = join(root, "other-factory");

    expect(await serviceLines(io({ env: { FACTORY_HOME: elsewhere } }), userHome)).toContain(
      "service ledger: installed for another factory home",
    );
  });

  it("reads other files in the unit folder as not ours, and has no lingering line on macOS", async () => {
    project("ledger");
    await service(["ledger"]);
    const folder = dirname(unit());
    for (const other of ["syncthing.service", "agent-factory-ledger.service.bak", "agent-factory-Bad!.service"]) {
      writeFileSync(join(folder, other), "");
    }

    expect(await serviceLines(io(), userHome)).toEqual([
      "service ledger: installed; its loop is not running",
      "service: lingering is on for this user, so its services start at boot",
    ]);
    await service(["ledger"], { platform: "darwin", answer: launchd({ held: false }) });
    expect(await serviceLines(io({ platform: "darwin" }), userHome)).toEqual([
      "service ledger: installed; its loop is not running",
    ]);
  });
});

describe("setup service door-discord installs the Discord door as a service of the user (ADR-0032 V4)", () => {
  const doorUnit = (): string => join(userHome, ".config", "systemd", "user", "agent-factory-door-discord.service");
  const doorLog = (): string => join(home, "door", "discord", "door.log");

  it("writes the door's unit with no project file, private to the user, then reloads, enables and restarts it", async () => {
    expect(await service(["door-discord"])).toBe(0);

    const text = readFileSync(doorUnit(), "utf8");
    expect(text).toContain('ExecStart="/opt/node/bin/node" "/opt/agent-factory/dist/cli.js" door discord');
    expect(text).toContain(`Environment="FACTORY_HOME=${home}"`);
    expect(text).toContain("RestartSec=60");
    expect(statSync(doorUnit()).mode & 0o777).toBe(0o600);
    expect(statSync(doorLog()).mode & 0o777).toBe(0o600);
    expect(commands()).toEqual([
      "systemctl --user show-environment",
      "systemctl --user daemon-reload",
      "systemctl --user enable agent-factory-door-discord.service",
      "systemctl --user restart agent-factory-door-discord.service",
      `loginctl show-user ${UID} --property=Linger --value`,
    ]);
    expect(out).toContain(`installed the service for the Discord door: ${doorUnit()}`);
    expect(out).toContain(
      `it runs \`agent-factory door discord\` and starts again after a failed exit; log ${doorLog()}`,
    );
  });

  it("names a setting only this shell holds, as for a project's loop", async () => {
    expect(await service(["door-discord"], { env: { FACTORY_MAX_USD: "3" } })).toBe(0);
    expect(err).toContain("FACTORY_MAX_USD (key caps.usdPerRun)");
  });

  it("removes the door's unit", async () => {
    await service(["door-discord"]);
    ran = [];
    expect(await service(["door-discord", "remove"])).toBe(0);
    expect(existsSync(doorUnit())).toBe(false);
    expect(commands()).toContain("systemctl --user disable --now agent-factory-door-discord.service");
  });

  it("shows the door in setup status with what the service manager says of it, and never as a project", async () => {
    await service(["door-discord"]);
    const active = (call: Ran): Answer =>
      call.bin === "systemctl" && call.args[1] === "is-active" ? { ...OK, stdout: "active\n" } : lingerIs("yes")(call);
    expect(await serviceLines(io({ answer: active }), userHome)).toEqual([
      "service door-discord: installed; systemd says it is active",
      "service: lingering is on for this user, so its services start at boot",
    ]);
    const failed = (call: Ran): Answer =>
      call.bin === "systemctl" ? { code: 3, stdout: "failed\n", stderr: "" } : lingerIs("yes")(call);
    expect((await serviceLines(io({ answer: failed }), userHome))[0]).toBe(
      "service door-discord: installed; systemd says it is failed; systemctl --user status agent-factory-door-discord.service says why",
    );
  });

  it("asks launchd about the door on macOS", async () => {
    await service(["door-discord"], { platform: "darwin", answer: launchd({ held: false }) });
    const held = (call: Ran): Answer => (call.bin === "launchctl" ? OK : NOT_FOUND);
    expect(await serviceLines(io({ platform: "darwin", answer: held }), userHome)).toEqual([
      "service door-discord: installed; launchd holds it",
    ]);
    expect(await serviceLines(io({ platform: "darwin", answer: () => NOT_FOUND }), userHome)).toEqual([
      "service door-discord: installed; launchd does not hold it",
    ]);
  });
});

describe("setup status fails a service that will not start at boot (ADR-0032 V3)", () => {
  it("fails while lingering is off and a unit is installed, and not while none is", async () => {
    expect((await serviceCheck(io({ answer: lingerIs("no") }), userHome)).ok).toBe(true);
    project("ledger");
    await service(["ledger"]);
    expect((await serviceCheck(io({ answer: lingerIs("no") }), userHome)).ok).toBe(false);
    expect((await serviceCheck(io({ answer: lingerIs("yes") }), userHome)).ok).toBe(true);
  });
});

describe("the setup command", () => {
  it("routes `setup service` to the service command and names it in its usage line", async () => {
    expect(await runCli(["setup", "service"], io())).toBe(64);
    expect(err).toBe("usage: agent-factory setup service <project>|door-discord [remove]\n");

    err = "";
    expect(await runCli(["setup", "nonsense"], io())).toBe(64);
    expect(err).toContain("| coordinator | service <project>|door-discord [remove]\n");
  });

  it("prints the service lines in `setup status`", async () => {
    project("ledger");
    await service(["ledger"]);
    out = "";

    await runCli(["setup", "status"], io());

    expect(out).toContain("service ledger: installed; its loop is not running\n");
  });
});
