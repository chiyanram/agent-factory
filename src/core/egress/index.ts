// index — the egress proxy for every box (#130). The caller passes the project, its allowlist (ADR-0014 P3) and, at
// work, the corporate proxy. openEgress checks the list, writes the Squid config and starts the project's own proxy, or
// keeps the one that runs that config (start.ts), then gives back the address and the network a box joins
// (BoxSpec.proxy and BoxSpec.network). One proxy per project.
//
// The Squid image is pinned (ADR-0012 S7); FACTORY_EGRESS_IMAGE may replace it.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PinnedImage } from "../box/types.js";
import type { Runner } from "../forge/api.js";
import { parseAllowlist } from "./allowlist.js";
import { squidConf, type Upstream } from "./squid.js";
import { configHash, egressNames, startEgress, type Started } from "./start.js";

export const DEFAULT_EGRESS_IMAGE =
  "ubuntu/squid:6.6-24.04_edge@sha256:8a3baed477e2c282ab8aa5edad442f69873246964f225c5c2ae8364b6610963c";

export { GIT_HOSTS, ownGitHostsOf, parseAllowlist, type Allowlist } from "./allowlist.js";
export { squidConf, PROXY_PORT, type Upstream } from "./squid.js";
export { proxyEnv, type ProxyAddress } from "./env.js";
export { upstreamOf, type UpstreamRead } from "./upstream.js";
export {
  HASH_LABEL,
  OUTBOUND_NETWORK,
  PROXY_FORMAT,
  configHash,
  egressNames,
  planNetwork,
  planProxy,
  readNetwork,
  readProxy,
  startEgress,
  type EgressNames,
  type ProxyState,
  type Started,
} from "./start.js";

export type EgressSetup = {
  readonly project: string;
  readonly allowlist: readonly string[];
  readonly gitHosts: readonly string[];
  readonly upstream: Upstream;
  readonly image: PinnedImage;
  readonly dir: string;
  readonly docker: { readonly run: Runner; readonly bin: string; readonly env: NodeJS.ProcessEnv };
};

async function writeConf(
  dir: string,
  text: string,
): Promise<{ readonly kind: "written"; readonly file: string } | { readonly kind: "failed"; readonly reason: string }> {
  const file = join(dir, "squid.conf");
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(file, text, { mode: 0o600 });
    return { kind: "written", file };
  } catch (error) {
    return {
      kind: "failed",
      reason: `cannot write ${file}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export async function openEgress(setup: EgressSetup): Promise<Started> {
  const list = parseAllowlist(setup.allowlist, setup.gitHosts);
  if (list.kind === "refused") {
    return { kind: "failed", reason: list.reason };
  }
  const text = squidConf({ hosts: list.hosts, upstream: setup.upstream });
  const conf = await writeConf(join(setup.dir, setup.project), text);
  if (conf.kind === "failed") {
    return conf;
  }
  return startEgress({
    docker: setup.docker,
    image: setup.image,
    confFile: conf.file,
    hash: configHash({ image: setup.image, conf: text }),
    names: egressNames(setup.project),
  });
}
