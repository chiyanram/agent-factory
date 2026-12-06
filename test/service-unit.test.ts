import { describe, expect, it } from "vitest";
import {
  DOOR,
  doorUnit,
  launchAgent,
  logFile,
  projectOf,
  servesHome,
  systemdUnit,
  unitFile,
  unitName,
  unwritable,
  type Unit,
} from "../src/core/service/unit.js";

const UNIT: Unit = {
  project: "ledger",
  node: "/opt/node/bin/node",
  cli: "/opt/agent-factory/dist/cli.js",
  home: "/home/ram/.factory",
  path: "/opt/node/bin:/usr/bin:/bin",
  pollMinutes: 7,
};

describe("the unit that runs a project's orchestrator loop as a service (#1023)", () => {
  it("is a systemd user unit that runs the service loop, restarts after the poll interval and never after a usage error", () => {
    expect(systemdUnit(UNIT)).toBe(
      [
        "[Unit]",
        "Description=agent-factory orchestrator loop for ledger",
        "",
        "[Service]",
        'ExecStart="/opt/node/bin/node" "/opt/agent-factory/dist/cli.js" dispatch ledger --service',
        'Environment="FACTORY_HOME=/home/ram/.factory"',
        'Environment="PATH=/opt/node/bin:/usr/bin:/bin"',
        "Restart=on-failure",
        "RestartSec=420",
        "RestartPreventExitStatus=64",
        "StandardOutput=append:/home/ram/.factory/runs/ledger/loop.log",
        "StandardError=append:/home/ram/.factory/runs/ledger/loop.log",
        "",
        "[Install]",
        "WantedBy=default.target",
        "",
      ].join("\n"),
    );
  });

  it("holds no setting and no token: FACTORY_HOME and PATH are its whole environment", () => {
    const named = [systemdUnit(UNIT), launchAgent(UNIT)].flatMap((text) => text.match(/FACTORY_[A-Z_]+/g) ?? []);
    expect([...new Set(named)]).toEqual(["FACTORY_HOME"]);
  });

  it("writes the command's path as systemd takes it: quoted, its percent sign doubled, its dollar sign left alone", () => {
    const odd = systemdUnit({ ...UNIT, node: "/opt/my node 100%/$bin/node" });
    expect(odd).toContain('ExecStart="/opt/my node 100%%/$bin/node" "/opt/agent-factory/dist/cli.js" dispatch');
  });

  it("keeps an argument with a space, a quote, a backslash, a percent sign or a dollar sign as one word", () => {
    const odd = systemdUnit({ ...UNIT, cli: '/opt/a "b" \\c 100% $d/cli.js' });
    expect(odd).toContain(
      'ExecStart="/opt/node/bin/node" "/opt/a \\"b\\" \\\\c 100%% $$d/cli.js" dispatch ledger --service',
    );
  });

  it("keeps a dollar sign in the environment and the log path single, and doubles a percent sign in both", () => {
    const odd = systemdUnit({ ...UNIT, home: "/home/a b/$x 100%" });
    expect(odd).toContain('Environment="FACTORY_HOME=/home/a b/$x 100%%"');
    expect(odd).toContain("StandardOutput=append:/home/a b/$x 100%%/runs/ledger/loop.log");
    expect(odd).toContain("StandardError=append:/home/a b/$x 100%%/runs/ledger/loop.log");
  });

  it("names a path no unit can hold: a control character anywhere, and on Linux a quote or a backslash in the command", () => {
    expect(unwritable("linux", UNIT)).toBe("");
    expect(unwritable("linux", { ...UNIT, node: "/opt/my node 100%/$bin/node" })).toBe("");
    for (const node of ["/opt/it's/node", '/opt/a"b/node', "/opt/a\\b/node"]) {
      expect(unwritable("linux", { ...UNIT, node })).toContain("a quote or a backslash");
      expect(unwritable("darwin", { ...UNIT, node })).toBe("");
    }
    for (const broken of [
      { path: "/usr/bin\n/bin" },
      { home: "/home/a\tb" },
      { cli: "/opt/a\rb.js" },
      { node: "/x\u007f" },
    ]) {
      expect(unwritable("linux", { ...UNIT, ...broken })).toContain("a control character");
      expect(unwritable("darwin", { ...UNIT, ...broken })).toContain("a control character");
    }
  });

  it("tells whether a unit's text serves a factory home, and not a home whose path only starts the same", () => {
    for (const platform of ["linux", "darwin"] as const) {
      const text = platform === "linux" ? systemdUnit(UNIT) : launchAgent(UNIT);
      expect(servesHome(platform, text, "/home/ram/.factory")).toBe(true);
      expect(servesHome(platform, text, "/home/ram/.fact")).toBe(false);
      expect(servesHome(platform, text, "/home/ram/.factory2")).toBe(false);
    }
  });

  it("is a LaunchAgent with the same parts: the command, the environment, the restart pace and the log", () => {
    const plist = launchAgent({ ...UNIT, home: "/Users/ram/.factory & co" });
    expect(plist).toContain("<key>Label</key>\n  <string>dev.agent-factory.ledger</string>");
    expect(plist).toContain(
      [
        "  <key>ProgramArguments</key>",
        "  <array>",
        "    <string>/opt/node/bin/node</string>",
        "    <string>/opt/agent-factory/dist/cli.js</string>",
        "    <string>dispatch</string>",
        "    <string>ledger</string>",
        "    <string>--service</string>",
        "  </array>",
      ].join("\n"),
    );
    expect(plist).toContain("<key>FACTORY_HOME</key>\n    <string>/Users/ram/.factory &amp; co</string>");
    expect(plist).toContain("<key>PATH</key>\n    <string>/opt/node/bin:/usr/bin:/bin</string>");
    expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(plist).toContain("<key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>");
    expect(plist).toContain("<key>ThrottleInterval</key>\n  <integer>420</integer>");
    expect(plist).toContain(
      "<key>StandardOutPath</key>\n  <string>/Users/ram/.factory &amp; co/runs/ledger/loop.log</string>",
    );
    expect(plist).toContain(
      "<key>StandardErrorPath</key>\n  <string>/Users/ram/.factory &amp; co/runs/ledger/loop.log</string>",
    );
    expect(launchAgent({ ...UNIT, path: "/a<b>:/bin" })).toContain("<string>/a&lt;b&gt;:/bin</string>");
    expect(plist.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);
    expect(plist.endsWith("</plist>\n")).toBe(true);
  });

  it("names the unit by the project, in the folder the platform's user services live in", () => {
    expect(unitName("ledger")).toBe("agent-factory-ledger.service");
    expect(unitFile({ platform: "linux", userHome: "/home/ram", env: {} }, "ledger")).toBe(
      "/home/ram/.config/systemd/user/agent-factory-ledger.service",
    );
    expect(unitFile({ platform: "linux", userHome: "/home/ram", env: { XDG_CONFIG_HOME: "/cfg" } }, "ledger")).toBe(
      "/cfg/systemd/user/agent-factory-ledger.service",
    );
    expect(unitFile({ platform: "darwin", userHome: "/Users/ram", env: {} }, "ledger")).toBe(
      "/Users/ram/Library/LaunchAgents/dev.agent-factory.ledger.plist",
    );
    expect(unitFile({ platform: "linux", userHome: "/home/ram", env: { XDG_CONFIG_HOME: "cfg" } }, "ledger")).toBe(
      "/home/ram/.config/systemd/user/agent-factory-ledger.service",
    );
    expect(unitFile({ platform: "win32", userHome: "C:/Users/ram", env: {} }, "ledger")).toBe("none");
  });

  it("reads the project back from a unit's file name, and from no other file", () => {
    expect(projectOf("linux", "agent-factory-ledger.service")).toBe("ledger");
    expect(projectOf("darwin", "dev.agent-factory.ledger.plist")).toBe("ledger");
    for (const other of [
      "syncthing.service",
      "agent-factory-ledger.service.bak",
      "agent-factory-.service",
      "my-agent-factory-ledger.service",
    ]) {
      expect(projectOf("linux", other)).toBe("none");
    }
    expect(projectOf("darwin", "agent-factory-ledger.service")).toBe("none");
    expect(projectOf("linux", "dev.agent-factory.ledger.plist")).toBe("none");
  });
});

describe("the unit that runs the Discord door as a service of the factory user (ADR-0032 V4)", () => {
  const DOOR_UNIT = doorUnit({ node: UNIT.node, cli: UNIT.cli, home: "/home/factory/.factory", path: UNIT.path });

  it("runs `door discord`, starts again a minute after a failed exit, never after a usage error, and logs beside its people.json", () => {
    expect(systemdUnit(DOOR_UNIT)).toBe(
      [
        "[Unit]",
        "Description=agent-factory Discord door",
        "",
        "[Service]",
        'ExecStart="/opt/node/bin/node" "/opt/agent-factory/dist/cli.js" door discord',
        'Environment="FACTORY_HOME=/home/factory/.factory"',
        'Environment="PATH=/opt/node/bin:/usr/bin:/bin"',
        "Restart=on-failure",
        "RestartSec=60",
        "RestartPreventExitStatus=64",
        "StandardOutput=append:/home/factory/.factory/door/discord/door.log",
        "StandardError=append:/home/factory/.factory/door/discord/door.log",
        "",
        "[Install]",
        "WantedBy=default.target",
        "",
      ].join("\n"),
    );
    expect(logFile(DOOR_UNIT)).toBe("/home/factory/.factory/door/discord/door.log");
  });

  it("is a LaunchAgent that runs `door discord` on macOS", () => {
    const plist = launchAgent(DOOR_UNIT);
    expect(plist).toContain("<key>Label</key>\n  <string>dev.agent-factory.door-discord</string>");
    expect(plist).toContain("    <string>door</string>\n    <string>discord</string>\n  </array>");
    expect(plist).toContain("<key>ThrottleInterval</key>\n  <integer>60</integer>");
  });

  it("is named apart from every project's unit, and no project is read back from its file", () => {
    expect(unitName(DOOR)).toBe("agent-factory-door-discord.service");
    expect(projectOf("linux", "agent-factory-door-discord.service")).toBe("none");
    expect(projectOf("darwin", "dev.agent-factory.door-discord.plist")).toBe("none");
  });
});
