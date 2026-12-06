// infra-exit — the exits a person lists in the project file as infrastructure (ADR-0030): a CI job whose runner's last
// exit line names one sorts as an infra red (dispatch/red-gate.ts), so the gate runs again once with no implementer
// run. It lives only in the project file, like a quarantine, because a branch or a rules pack must not choose how its
// own red is sorted. None is listed by default. The settings layers check the list when they read the project file
// (settings/keys.ts), so a bad one fails that read.
//
//   <home>/projects/<project>.json
//   {"infraExit": [137, 75]}

import type { Result } from "../forge/api.js";
import { readProjectRaw } from "../project.js";
import { prop } from "../field.js";

export async function readInfraExit(input: {
  readonly home: string;
  readonly project: string;
}): Promise<Result<readonly number[]>> {
  const raw = await readProjectRaw(input, "no infraExit");
  if (raw.kind !== "ok") {
    return raw.kind === "missing" ? { kind: "ok", value: [] } : raw;
  }
  const value = prop(raw.value, "infraExit");
  return { kind: "ok", value: Array.isArray(value) ? value.filter((n): n is number => typeof n === "number") : [] };
}
