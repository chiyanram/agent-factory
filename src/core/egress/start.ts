// start — creates the egress networks and starts the proxy container, through the docker CLI (#130). The box joins
// only its project's internal network, so the proxy is its only way out. Nothing here throws.
//
//   factory-int-<project>     docker network create --internal: no route out (Docker sets no default route and drops
//                             traffic to other networks, so one project's box cannot reach another project's proxy)
//   factory-ext               a plain bridge, shared: the proxies' way out; it holds no policy
//   factory-egress-<project>  the project's Squid container, on both networks, with only that project's allowlist
//
// One proxy per project: two projects' passes run at once, and a shared proxy would let one pass swap the allowlist
// under the other's box. An internal network of that name that is not --internal is refused, never reused: a box on it
// would have an open network.
//
// A box of the project may be running on the proxy when another box starts, so a start keeps a proxy that is running,
// is on both networks and carries the hash of the config rendered now (the factory.egress.hash label: the Squid config
// and the image). Any other proxy is removed and created again, so a changed allowlist or image always takes effect;
// replacing it cuts every connection through it. The config goes in with `docker cp`, not a bind mount, because
// Rancher Desktop shares no $HOME with its VM (ADR-0012 S8).
//
// A docker failure is never read as an absent network or proxy, so a broken docker never makes one to create.

import { createHash } from "node:crypto";
import type { Call, Exit, Runner } from "../forge/api.js";
import type { PinnedImage } from "../box/types.js";
import { PROXY_PORT } from "./squid.js";
import type { ProxyAddress } from "./env.js";

export const OUTBOUND_NETWORK = "factory-ext";
export const HASH_LABEL = "factory.egress.hash";
export const PROXY_FORMAT = `{{.State.Running}}|{{index .Config.Labels "${HASH_LABEL}"}}|{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}`;

export type EgressNames = { readonly proxy: string; readonly network: string };

export function egressNames(project: string): EgressNames {
  return { proxy: `factory-egress-${project}`, network: `factory-int-${project}` };
}

export type Started =
  | { readonly kind: "started"; readonly proxy: ProxyAddress; readonly network: string }
  | { readonly kind: "failed"; readonly reason: string };

export type NetworkState = { readonly kind: "absent" } | { readonly kind: "present"; readonly internal: boolean };
export type NetworkPlan =
  | { readonly kind: "create" }
  | { readonly kind: "keep" }
  | { readonly kind: "refused"; readonly reason: string };

export function planNetwork(input: {
  readonly name: string;
  readonly state: NetworkState;
  readonly internal: boolean;
}): NetworkPlan {
  const { name, state, internal } = input;
  if (state.kind === "absent") {
    return { kind: "create" };
  }
  return state.internal === internal
    ? { kind: "keep" }
    : {
        kind: "refused",
        reason: `network ${name} exists with internal=${state.internal}, but the factory needs internal=${internal}; remove it with: docker network rm ${name}`,
      };
}

export function readNetwork(exit: Exit): NetworkState | { readonly kind: "failed"; readonly reason: string } {
  if (exit.code === 0) {
    return { kind: "present", internal: exit.stdout.trim() === "true" };
  }
  return /no such network|not found/i.test(exit.stderr)
    ? { kind: "absent" }
    : { kind: "failed", reason: `docker network inspect: ${exit.stderr.trim()}` };
}

type Docker = { readonly run: Runner; readonly bin: string; readonly env: NodeJS.ProcessEnv };
type Step = (docker: Docker) => Promise<{ readonly kind: "ok" } | { readonly kind: "failed"; readonly reason: string }>;

function call(docker: Docker, args: readonly string[]): Call {
  return { bin: docker.bin, args, stdin: "", env: docker.env };
}

async function step(
  docker: Docker,
  args: readonly string[],
): Promise<{ readonly kind: "ok" } | { readonly kind: "failed"; readonly reason: string }> {
  const exit = await docker.run(call(docker, args));
  return exit.code === 0
    ? { kind: "ok" }
    : { kind: "failed", reason: `docker ${args.slice(0, 2).join(" ")}: ${exit.stderr.trim()}` };
}

async function act(
  docker: Docker,
  name: string,
  internal: boolean,
  state: NetworkState,
): Promise<{ readonly kind: "ok" } | { readonly kind: "failed"; readonly reason: string }> {
  const plan = planNetwork({ name, state, internal });
  switch (plan.kind) {
    case "keep":
      return { kind: "ok" };
    case "refused":
      return { kind: "failed", reason: plan.reason };
    case "create":
      return step(docker, ["network", "create", ...(internal ? ["--internal"] : []), name]);
  }
}

function ensureNetwork(name: string, internal: boolean): Step {
  return async (docker) => {
    const state = readNetwork(
      await docker.run(call(docker, ["network", "inspect", "--format", "{{.Internal}}", name])),
    );
    return state.kind === "failed" ? state : act(docker, name, internal, state);
  };
}

export function configHash(input: { readonly image: PinnedImage; readonly conf: string }): string {
  return createHash("sha256").update(`${input.image.ref}\n${input.conf}`).digest("hex");
}

export type ProxyState =
  | { readonly kind: "absent" }
  | {
      readonly kind: "present";
      readonly running: boolean;
      readonly hash: string;
      readonly networks: readonly string[];
    };

export function readProxy(exit: Exit): ProxyState | { readonly kind: "failed"; readonly reason: string } {
  if (exit.code !== 0) {
    return /no such (container|object)/i.test(exit.stderr)
      ? { kind: "absent" }
      : { kind: "failed", reason: `docker container inspect: ${exit.stderr.trim()}` };
  }
  return presentProxy(exit.stdout.trim().split("|"));
}

function presentProxy(fields: readonly string[]): ProxyState {
  const [running, hash, networks] = [0, 1, 2].map((i) => fields[i] ?? "");
  return {
    kind: "present",
    running: running === "true",
    hash: hash ?? "",
    networks: (networks ?? "").split(/\s+/).filter(Boolean),
  };
}

export function planProxy(input: {
  readonly state: ProxyState;
  readonly hash: string;
  readonly networks: readonly string[];
}): "keep" | "replace" {
  const { state } = input;
  const kept =
    state.kind === "present" &&
    state.running &&
    state.hash === input.hash &&
    input.networks.every((n) => state.networks.includes(n));
  return kept ? "keep" : "replace";
}

function removeProxy(name: string): Step {
  return async (docker) => {
    const exit = await docker.run(call(docker, ["rm", "--force", name]));
    return exit.code === 0 || /no such container/i.test(exit.stderr)
      ? { kind: "ok" }
      : { kind: "failed", reason: `docker rm: ${exit.stderr.trim()}` };
  };
}

type ProxyInput = {
  readonly image: PinnedImage;
  readonly confFile: string;
  readonly hash: string;
  readonly names: EgressNames;
};

function replaceSteps(input: ProxyInput): readonly Step[] {
  const { proxy, network } = input.names;
  return [
    removeProxy(proxy),
    (d) =>
      step(d, [
        "create",
        "--name",
        proxy,
        "--label",
        `${HASH_LABEL}=${input.hash}`,
        "--network",
        OUTBOUND_NETWORK,
        "--restart",
        "unless-stopped",
        input.image.ref,
      ]),
    (d) => step(d, ["cp", input.confFile, `${proxy}:/etc/squid/squid.conf`]),
    (d) => step(d, ["network", "connect", network, proxy]),
    (d) => step(d, ["start", proxy]),
  ];
}

async function inOrder(docker: Docker, steps: readonly Step[]): ReturnType<Step> {
  for (const s of steps) {
    const done = await s(docker);
    if (done.kind === "failed") {
      return done;
    }
  }
  return { kind: "ok" };
}

function ensureProxy(input: ProxyInput): Step {
  return async (docker) => {
    const { proxy, network } = input.names;
    const state = readProxy(await docker.run(call(docker, ["container", "inspect", "--format", PROXY_FORMAT, proxy])));
    if (state.kind === "failed") {
      return state;
    }
    const plan = planProxy({ state, hash: input.hash, networks: [OUTBOUND_NETWORK, network] });
    return plan === "keep" ? { kind: "ok" } : inOrder(docker, replaceSteps(input));
  };
}

export async function startEgress(input: ProxyInput & { readonly docker: Docker }): Promise<Started> {
  const { proxy, network } = input.names;
  const done = await inOrder(input.docker, [
    ensureNetwork(network, true),
    ensureNetwork(OUTBOUND_NETWORK, false),
    ensureProxy(input),
  ]);
  return done.kind === "failed" ? done : { kind: "started", proxy: { host: proxy, port: PROXY_PORT }, network };
}
