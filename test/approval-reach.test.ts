import { describe, expect, it } from "vitest";
import { approvalsReach, personOf, type Fs, type Node, type Person } from "../src/core/approval-reach.js";
import type { Call, Exit } from "../src/core/forge/api.js";

const FACTORY = 998;
const RAM: Person = { name: "ram", uid: 1000, gids: [1000, 27] };
const HOME = "/home/factory/.factory";
const APPROVALS = `${HOME}/approvals`;

const dir = (uid: number, mode: number, gid = uid): Node => ({ uid, gid, mode, dir: true });
const file = (uid: number, mode: number, gid = uid): Node => ({ uid, gid, mode, dir: false });

const SOUND: Readonly<Record<string, Node>> = {
  "/": dir(0, 0o755),
  "/home": dir(0, 0o755),
  "/home/factory": dir(FACTORY, 0o750),
  [HOME]: dir(FACTORY, 0o700),
  [APPROVALS]: dir(FACTORY, 0o700),
  [`${APPROVALS}/ledger`]: dir(FACTORY, 0o700),
  [`${APPROVALS}/ledger/PROJ-1.json`]: file(FACTORY, 0o600),
};

function fsOf(nodes: Readonly<Record<string, Node>>, links: Readonly<Record<string, string>> = {}): Fs {
  const real = (path: string): string => {
    const hit = Object.keys(links).find((from) => path === from || path.startsWith(`${from}/`));
    return hit === undefined ? path : `${links[hit] ?? ""}${path.slice(hit.length)}`;
  };
  return {
    stat: async (path) => nodes[path] ?? "none",
    list: async (folder) =>
      Object.keys(nodes)
        .filter((p) => p.startsWith(`${folder}/`) && !p.slice(folder.length + 1).includes("/"))
        .map((p) => p.slice(folder.length + 1)),
    real: async (path) => real(path),
  };
}

const reach = (nodes: Readonly<Record<string, Node>>, person: Person = RAM, links = {}) =>
  approvalsReach({ home: HOME, person, fs: fsOf(nodes, links) });

describe("the approvals are out of the coordinator's OS user's reach (ADR-0012 S1, S2; ADR-0032 V2)", () => {
  it("finds nothing when the factory user owns the approvals and every folder above them is closed to the coordinator", async () => {
    expect(await reach(SOUND)).toEqual([]);
  });

  it("names a folder or a record the coordinator's user owns", async () => {
    expect(await reach({ ...SOUND, [APPROVALS]: dir(RAM.uid, 0o700) })).toEqual([`ram owns ${APPROVALS}`]);
    const record = `${APPROVALS}/ledger/PROJ-1.json`;
    expect(await reach({ ...SOUND, [record]: file(RAM.uid, 0o600) })).toEqual([`ram owns ${record}`]);
  });

  it("names a folder or a record the coordinator's user may write through its group, and not one of a group it is not in", async () => {
    expect(await reach({ ...SOUND, [APPROVALS]: dir(FACTORY, 0o770, 27) })).toEqual([
      `ram can write ${APPROVALS} through group 27`,
    ]);
    expect(await reach({ ...SOUND, [APPROVALS]: dir(FACTORY, 0o770, FACTORY) })).toEqual([]);
  });

  it("names a folder above the approvals that anyone may write, since a writer there can move the approvals away", async () => {
    expect(await reach({ ...SOUND, "/home/factory": dir(FACTORY, 0o777) })).toEqual([
      "ram can write /home/factory as anyone may",
    ]);
  });

  it("passes a sticky folder above the approvals, such as /tmp, but not one where the approvals folder would be made", async () => {
    const underTmp = { "/": dir(0, 0o755), "/tmp": dir(0, 0o1777) };
    expect(await approvalsReach({ home: "/tmp/fh", person: RAM, fs: fsOf(underTmp) })).toEqual([
      "ram can write /tmp as anyone may",
    ]);
    const made = { ...underTmp, "/tmp/fh": dir(FACTORY, 0o700) };
    expect(await approvalsReach({ home: "/tmp/fh", person: RAM, fs: fsOf(made) })).toEqual([]);
  });

  it("follows a link on the path and checks the folders it leads to as well", async () => {
    const linked = { ...SOUND, "/data": dir(RAM.uid, 0o755), "/data/factory": dir(FACTORY, 0o700) };
    expect(await reach(linked, RAM, { [HOME]: "/data/factory" })).toEqual(["ram owns /data"]);
  });

  it("names a Docker socket the coordinator's user may write, since that is root on the host", async () => {
    const socket = { uid: 0, gid: 999, mode: 0o140660, dir: false };
    const sockets = ["/var/run/docker.sock"];
    const inDocker = { ...RAM, gids: [...RAM.gids, 999] };
    expect(
      await approvalsReach({
        home: HOME,
        person: inDocker,
        fs: fsOf({ ...SOUND, "/var/run/docker.sock": socket }),
        sockets,
      }),
    ).toEqual(["ram can write /var/run/docker.sock through group 999, the Docker socket, which is root on this host"]);
    expect(
      await approvalsReach({
        home: HOME,
        person: RAM,
        fs: fsOf({ ...SOUND, "/var/run/docker.sock": socket }),
        sockets,
      }),
    ).toEqual([]);
  });

  it("reads a Docker socket through its link, not the link's own open mode", async () => {
    const nodes = {
      ...SOUND,
      "/var/run/docker.sock": { uid: 0, gid: 0, mode: 0o120777, dir: false },
      "/run/docker.sock": { uid: 0, gid: 999, mode: 0o140660, dir: false },
    };
    const links = { "/var/run/docker.sock": "/run/docker.sock" };
    const sockets = ["/var/run/docker.sock"];
    expect(await approvalsReach({ home: HOME, person: RAM, fs: fsOf(nodes, links), sockets })).toEqual([]);
  });

  it("names root as able to write anything", async () => {
    expect(await reach(SOUND, { name: "root", uid: 0, gids: [0] })).toEqual(["root can write every file on the host"]);
  });
});

describe("the coordinator's OS user, read with id", () => {
  const runner = (answers: Readonly<Record<string, Exit>>) => {
    const calls: string[] = [];
    const run = async (call: Call): Promise<Exit> => {
      const said = [call.bin, ...call.args].join(" ");
      calls.push(said);
      return answers[said] ?? { code: 1, stdout: "", stderr: "id: 'bob': no such user" };
    };
    return { calls, run };
  };

  it("reads its uid and every group it is in", async () => {
    const fake = runner({
      "id -u ram": { code: 0, stdout: "1000\n", stderr: "" },
      "id -G ram": { code: 0, stdout: "1000 27 110\n", stderr: "" },
    });
    expect(await personOf({ name: "ram", run: fake.run, env: {} })).toEqual({
      kind: "ok",
      value: { name: "ram", uid: 1000, gids: [1000, 27, 110] },
    });
  });

  it("fails on a user the host does not know", async () => {
    expect(await personOf({ name: "bob", run: runner({}).run, env: {} })).toEqual({
      kind: "failed",
      reason: "cannot read the OS user bob: id: 'bob': no such user",
    });
  });
});
