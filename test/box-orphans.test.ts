import { describe, expect, it } from "vitest";
import type { Call, Exit, Runner } from "../src/core/forge/api.js";
import { removeOrphans } from "../src/core/box/orphans.js";

const LIVE = "4242:live:boot-b:99";
const DEAD = "1111:dead:boot-a:7";

type Container = { readonly name: string; readonly run: string; readonly project: string; readonly ticket: string };

const LABELLED: readonly Container[] = [
  { name: "factory-box-dead", run: DEAD, project: "ledger", ticket: "42" },
  { name: "factory-box-live", run: LIVE, project: "ledger", ticket: "7" },
];

function lineOf(c: Container): string {
  return [c.name, c.run, c.project, c.ticket].join("\t");
}

function fakeDocker(
  containers: readonly Container[],
  answers: Readonly<Record<string, Exit>> = {},
): { readonly calls: Call[]; readonly run: Runner } {
  const calls: Call[] = [];
  const run: Runner = async (c) => {
    calls.push(c);
    const answer = answers[c.args[0] ?? ""];
    if (answer !== undefined) {
      return answer;
    }
    const listed = c.args[0] === "ps" ? `${containers.map(lineOf).join("\n")}\n` : "";
    return { code: 0, stdout: listed, stderr: "" };
  };
  return { calls, run };
}

async function swept(
  containers: readonly Container[],
  answers: Readonly<Record<string, Exit>> = {},
): Promise<{
  readonly calls: readonly string[];
  readonly asked: readonly string[];
  readonly lines: readonly string[];
}> {
  const fake = fakeDocker(containers, answers);
  const asked: string[] = [];
  const lines: string[] = [];
  await removeOrphans({
    docker: { run: fake.run, bin: "docker", env: { PATH: "/usr/bin" } },
    alive: async (run) => {
      asked.push(run);
      return run === LIVE;
    },
    log: (line) => lines.push(line),
  });
  return { calls: fake.calls.map((c) => c.args.join(" ")), asked, lines };
}

describe("removeOrphans: the runners a dead run left", () => {
  it("lists only the containers that carry the factory's run label", async () => {
    const { calls } = await swept([]);
    expect(calls).toEqual([
      'ps --all --no-trunc --filter label=agent-factory.run --format {{.Names}}\t{{.Label "agent-factory.run"}}\t{{.Label "agent-factory.project"}}\t{{.Label "agent-factory.ticket"}}',
    ]);
  });

  it("removes a labelled runner whose run is not alive, with its volumes, and says what it removed", async () => {
    const { calls, lines } = await swept(LABELLED);
    expect(calls).toContain("rm --force --volumes factory-box-dead");
    expect(lines).toEqual([
      `removed the orphan runner factory-box-dead (project ledger, ticket 42): the run that started it (${DEAD}) is gone`,
    ]);
  });

  it("leaves a labelled runner whose run is alive", async () => {
    const { calls } = await swept(LABELLED);
    expect(calls.filter((c) => c.startsWith("rm"))).toEqual(["rm --force --volumes factory-box-dead"]);
  });

  it("never touches a container with no run label, even when docker lists one", async () => {
    const unlabelled = { name: "postgres", run: "", project: "", ticket: "" };
    const { calls, asked, lines } = await swept([unlabelled]);
    expect(calls.filter((c) => c.startsWith("rm"))).toEqual([]);
    expect(asked).toEqual([]);
    expect(lines).toEqual([]);
  });

  it("removes nothing and says so when docker cannot list its containers", async () => {
    const down = { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" };
    const { calls, lines } = await swept(LABELLED, { ps: down });
    expect(calls.filter((c) => c.startsWith("rm"))).toEqual([]);
    expect(lines).toEqual(["orphan runners not removed: docker ps: Cannot connect to the Docker daemon"]);
  });

  it("says which runner it could not remove", async () => {
    const stuck = { code: 1, stdout: "", stderr: "Error response from daemon: device or resource busy" };
    const { lines } = await swept(LABELLED, { rm: stuck });
    expect(lines).toEqual([
      "could not remove the orphan runner factory-box-dead (project ledger, ticket 42): docker rm: Error response from daemon: device or resource busy",
    ]);
  });
});
