// agent — the agent CLI seam (ADR-0022): every model run the factory starts goes through one adapter, as every git
// host call goes through the Forge seam. The adapter owns the trust boundary: the argv, the environment the CLI gets,
// and the run's time limit. Claude Code is the adapter every run uses; switch.ts keeps a project file from naming
// Copilot for a role.
//
//   FACTORY_CLAUDE   the claude CLI (default: claude); a writer run in a vm starts the image's own, which it pins
//
// **Today:** the coordinator still builds its own argv (#691). No Copilot adapter is built: #697 builds the read-only
// kind and checks a real run, and #698 the writer kind.

import type { Sessions } from "../review/live.js";
import type { Model } from "../review/model.js";
import { claudeEnv, claudeModel, claudeSessions } from "./claude.js";
import { claudeWriter, type ClaudeWriter } from "./claude-writer.js";
import { claudeLogin, type Login } from "./login.js";
import { runInFolder, type FolderRunner } from "./folder.js";

export type AgentCli = {
  readonly name: "claude";
  readonly readOnly: Model;
  readonly sessions: Sessions;
  readonly writer: ClaudeWriter;
  readonly login: (token?: Readonly<Record<string, string>>) => Promise<Login>;
};

export const SESSIONS_MS = 60_000;

export function openAgentCli(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly run?: FolderRunner;
  readonly minuteMs?: number;
  readonly sessionsMs?: number;
  readonly loginMs?: number;
}): AgentCli {
  const setup = {
    bin: input.env.FACTORY_CLAUDE ?? "claude",
    env: claudeEnv(input.env),
    run: input.run ?? runInFolder,
    minuteMs: input.minuteMs ?? 60_000,
    sessionsMs: input.sessionsMs ?? SESSIONS_MS,
  };
  return {
    name: "claude",
    readOnly: claudeModel(setup),
    sessions: claudeSessions(setup),
    writer: claudeWriter(setup.bin),
    login: claudeLogin({ bin: setup.bin, env: setup.env, run: setup.run, ms: input.loginMs }),
  };
}
