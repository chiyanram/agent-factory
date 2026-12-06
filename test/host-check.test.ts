import { describe, expect, it } from "vitest";
import { hostChecks, type HostProbe } from "../src/core/host-check.js";
import type { Call, Exit } from "../src/core/forge/api.js";
import type { BoxChoice } from "../src/core/box/index.js";

const OK: Exit = { code: 0, stdout: "", stderr: "" };
const VM: BoxChoice = { kind: "chosen", place: "vm", risks: [] };
const SRT: BoxChoice = { kind: "chosen", place: "srt", risks: [] };

type Answers = Readonly<Record<string, Exit>>;

function probe(over: Partial<HostProbe> = {}, answers: Answers = {}): HostProbe & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    platform: "linux",
    uid: 998,
    node: "26.1.0",
    engines: ">=26",
    box: VM,
    docker: "docker",
    env: {},
    run: async (call: Call) => {
      const said = [call.bin, ...call.args].join(" ");
      calls.push(said);
      return (
        answers[said] ?? (call.bin === "docker" ? { ...OK, stdout: "io.containerd.runc.v2\nrunc\nsysbox-runc\n" } : OK)
      );
    },
    others: async () => ({ kind: "ok", value: [] }),
    approvals: async () => ({ kind: "unset" }),
    ...over,
  };
}

const lines = async (p: HostProbe) => (await hostChecks(p)).map((c) => `${c.ok ? "ok" : "FAIL"} ${c.line}`);

describe("setup status checks the host before the orchestrator runs on it unattended (ADR-0032 V3)", () => {
  it("is all green on a Linux VM with Node 26, a user service manager, Sysbox, and the approvals out of reach", async () => {
    const p = probe({ approvals: async () => ({ kind: "clear", name: "ram" }) });
    expect(await lines(p)).toEqual([
      "ok node: 26.1.0",
      "ok user services: systemctl --user answers for this user",
      "ok vm runner: docker has the sysbox-runc runtime",
      "ok approvals: out of reach of the coordinator's OS user ram",
    ]);
    expect(p.calls).toEqual([
      "systemctl --user show-environment",
      "docker info --format {{range $name, $_ := .Runtimes}}{{$name}}\n{{end}}",
    ]);
  });

  it("fails a Node older than the package needs", async () => {
    expect((await lines(probe({ node: "24.11.0" })))[0]).toBe(
      "FAIL node: 24.11.0, but agent-factory needs >=26; install Node 26 for this OS user",
    );
  });

  it("fails a Linux host whose user service manager does not answer, and says how to reach it", async () => {
    const p = probe(
      {},
      { "systemctl --user show-environment": { code: 1, stdout: "", stderr: "Failed to connect to bus" } },
    );
    expect((await lines(p))[1]).toBe(
      "FAIL user services: systemctl --user does not answer for this user (Failed to connect to bus): the services and the srt runner's caps run under it; turn lingering on (sudo loginctl enable-linger 998) and set XDG_RUNTIME_DIR=/run/user/998",
    );
  });

  it("fails the vm runner without Sysbox, or without docker", async () => {
    const info = "docker info --format {{range $name, $_ := .Runtimes}}{{$name}}\n{{end}}";
    const runc = probe({}, { [info]: { ...OK, stdout: "runc\n" } });
    expect(await lines(runc)).toContain(
      "FAIL vm runner: docker has no sysbox-runc runtime; install Sysbox on this host, since the runner never runs --privileged",
    );
    const none = probe({}, { [info]: { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" } });
    expect(await lines(none)).toContain("FAIL vm runner: docker does not answer: Cannot connect to the Docker daemon");
  });

  it("fails the srt runner on a Linux host other people share, and passes it where no one else has an account", async () => {
    const shared = probe({ box: SRT, others: async () => ({ kind: "ok", value: ["ana"] }) });
    expect(await lines(shared)).toContain(
      "FAIL srt runner: other people have an account on this host (ana): srt hides only your own home, so a run could read what they left readable; use the vm runner here",
    );
    expect(await lines(probe({ box: SRT }))).toContain("ok srt runner: no other person has an account on this host");
  });

  it("asks nothing of systemd or docker on macOS, and nothing of docker for the srt runner", async () => {
    const mac = probe({ platform: "darwin", box: SRT, others: async () => ({ kind: "ok", value: ["ana"] }) });
    expect(await lines(mac)).toEqual([
      "ok node: 26.1.0",
      "ok approvals: coordinator.user is not set, so nothing checks that the coordinator's OS user cannot write them",
    ]);
    expect(mac.calls).toEqual([]);
  });

  it("fails approvals the coordinator's OS user can write, or a user it cannot read", async () => {
    const reached = probe({
      approvals: async () => ({ kind: "reached", name: "ram", problems: ["ram owns /f/approvals", "ram owns /f"] }),
    });
    expect(await lines(reached)).toContain(
      "FAIL approvals: the coordinator's OS user ram can write them: ram owns /f/approvals; ram owns /f",
    );
    const unknown = probe({ approvals: async () => ({ kind: "failed", reason: "cannot read the OS user bob" }) });
    expect(await lines(unknown)).toContain("FAIL approvals: cannot read the OS user bob");
  });
});
