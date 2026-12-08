// help — the text `agent-factory --help` prints: a block per command, the options and the settings. Each command
// module owns the block of its own commands; this module joins them in the order a person reads them and keeps the
// internal commands (the coordinator's, the orchestrator's and the hooks') out of the first page.

import { LOOP_HELP } from "./loop-cli.js";
import { REQUEST_HELP } from "./request-cli.js";
import { EVAL_HELP } from "./eval-cli.js";
import { EGRESS_HELP } from "./egress-cli.js";
import { USAGE_HELP } from "./usage-cli.js";
import { TRACE_HELP } from "./trace-cli.js";
import { RETRO_HELP } from "./retro-cli.js";
import { BOARD_HELP } from "./board-cli.js";
import { HANDOFF_HELP } from "./handoff-cli.js";
import { WAITING_HELP } from "./waiting-cli.js";
import { DOOR_HELP } from "./door-cli.js";
import { INIT_HELP } from "./init-cli.js";
import { CACHE_HELP } from "./cache-cli.js";
import { ONBOARD_HELP } from "./onboard-cli.js";

export const HELP_COMMANDS = `  poll                         one line of facts per open change, read from the forge
  spec <project> <ticket>      check a ticket's local spec: its hash, or what it is missing
  spec <project> <ticket> --show
                               print the ticket's spec text as stored, whether or not it passes the checks (#542)
  spec --template <ticket>     print an empty spec to fill in
  start <project> <ticket> [--yes] [--no-loop]
                               a human's START: open the ticket (in the tiny lane it also lets the build begin); asks
                               first, exit 3, when factory/<ticket> is already on the git host; --yes is the answer.
                               It starts the orchestrator loop in the background when none runs (--no-loop: not).
                               A human runs it; the coordinator's settings deny it
  approve <project> <ticket> <hash> [--no-loop]
                               record the human's approval of the spec, its ## Design included, with exactly the hash
                               spec printed (all 64 characters), and start the orchestrator loop in the background
                               when none runs (--no-loop: not). A human runs it; the coordinator's settings deny it
  waive <project> <ticket> <head>
                               record the human's waiver of the test checks at that head (the full commit id the
                               hits were listed at): the ready check clears them, and flags a cleared file again only
                               if a later head changes it. A human runs it; the coordinator's settings deny it
  review-again <project> <ticket> <hash>
                               record the human's word "review once more" at the design-review round cap, with
                               exactly the hash spec printed: one more design-review round runs at that hash. A
                               human runs it; the coordinator's settings deny it
  approval <project> <ticket>  whether work may start: approved (0), stale (3), missing (4), refused (1)
  review <project> <number>    one review round on a claimed change: pack, find, verify, threads, status box, summary;
                               the contract is the approved spec of the ticket its factory/<ticket> branch names;
                               exit 0 posted or reused, 3 when the head moved, 1 otherwise
  dispatch <project> [--once]  the orchestrator loop over the project's started and approved tickets and their PRs:
                               a pass decides each with the table and acts, then waits FACTORY_POLL_MINUTES while a
                               ticket is in flight, and ends by itself when none is, or when a cap or a step not set
                               up holds every run back (it says why and when to run it again); --once: one pass
                               (--dry-run: one pass that decides and acts on none); --service: it does not end
                               there but waits and runs a pass again, for a machine that works tickets all day, and
                               a START or an approval at a door ends its wait at once. It refuses to start while the
                               coordinator's settings are looser than its wall, while coordinator.user can write the
                               approvals, and while another loop runs for the project
  app-token <owner/name>       run as the factory user only, through its one sudo rule: a GitHub App token for that
                               repository, as JSON {token, login, expiresAt}
  setup claude [--seat coordinator]
                               store the box's model-only token: run claude setup-token first, then paste it
                               at the hidden prompt; it is never printed (#136). --seat coordinator stores the
                               coordinator's own, in its OS user's ~/.config/agent-factory (#550)
  setup copilot [YYYY-MM-DD]   store the model-only token for Copilot runs: a fine-grained token with only the
                               Copilot requests permission, at the hidden prompt, and its expiry date (#690)
  setup discord                store the Discord webhook the dispatcher pings through, at a hidden prompt (#119)
  setup door-discord           store the Discord door bot's token at a hidden prompt, in
                               <factory home>/door/discord/token at mode 600; it is never printed
  setup status                 the box chosen, its risks, and whether the claude token (and a copilot one) is
                               valid, and the coordinator seat's own token for this OS user; and the host: the
                               Node, the user service manager, Sysbox for vm, no other person beside srt, and the
                               approvals out of coordinator.user's reach; exit 1 when one fails
  setup coordinator            write the coordinator's settings (its wall, read-only) and instructions into
                               <home>/coordinator
  setup service <project>|door-discord [remove]
                               install the project's orchestrator loop, or the Discord door, as a service of this
                               user (systemd on Linux, launchd on macOS), so it is back after a reboot; remove stops
                               and removes it
  coordinator [<project>] [copilot]
                               start the coordinator's session there, with only those settings (#106), for the
                               project named, else the one in <home>/projects: its commands act on it when they name
                               none, so it needs no FACTORY_* export (#382)
  coordinator <project> --discord
                               start it in the project's Discord channel, through Claude Code's Discord channel
                               plugin, after checking the state folder's .env and access.json (#732)
  coordinator-brief            the coordinator's SessionStart hook, not yours: its role, its wall and the handoff
                               note for its project; it always exits 0
  coordinator-turn             the coordinator's Stop hook, not yours: logs each turn's context size and asks for
                               a reset below the client's compaction; it always exits 0
  plugin add <path|name>       register a plugin: run its describe, record its absolute path and sha256 (#134)
  plugin update <name> [<sha>] test a new version and show its hash and new writes; record it with that hash
  plugin update <project> <name@marketplace> [<commit>]
                               fetch a listed plugin, show the change, run config check, then move its pin
  plugin test <path|name>      the contract test kit: handshake, fixtures, bad input, unknown op, stdout, env, tokens
  plugin list                  the registered plugins
  config show <project>        every settings key: its value, layer, file:line and class (--json: as JSON)
  config check <project>       check the resolved layers, and show each Claude Code plugin the factory needs: exit 0 or 1
  config set <project> <key> <value>
                               change one key of the project file, checked first, every other byte kept
  team update <project> [<commit>]
                               show what the team's new commit changes, check it, then move the project's pin
${USAGE_HELP}${TRACE_HELP}${RETRO_HELP}${BOARD_HELP}${HANDOFF_HELP}${WAITING_HELP}${DOOR_HELP}${ONBOARD_HELP}${REQUEST_HELP}  box build <project>          build the box image on this host (the base, then <home>/projects/<project>/box.Dockerfile
                               if there is one) and pin its ID in <home>/projects/<project>/box.json; run it again
                               after an upgrade
${CACHE_HELP}${INIT_HELP}${LOOP_HELP}${EVAL_HELP}${EGRESS_HELP}`;

const HELP_TAIL = `options:
  --help      show this help
  --all       with --help: the internal commands too
  --version   show the package version
  --json      poll: print the parsed records as JSON

settings:
  FACTORY_QUIET_MINUTES  dispatch: how long an open question may sit before the claim is released (default 30)
  FACTORY_QUESTIONS    dispatch: round asks every open question at once, with choices (default); or one-at-a-time
  FACTORY_POLL_MINUTES   dispatch: the wait between the loop's passes; status flags a loop late after 3 (default 5)
  FACTORY_HOME         where specs and approvals live (default ~/.factory): <home>/specs/<project>/<ticket>/spec.md
  FACTORY_FORGE        gitlab (default) or github; the project file's gitHost
  FACTORY_PROJECT      the project: owner/name on GitHub, the full path on GitLab; the project file's gitHostProject
  FACTORY_CLAIM_LABEL  the label a claimed change carries (default agent::claimed)
  FACTORY_GH           the gh to call (default gh); FACTORY_GLAB the glab to call (default glab)
  FACTORY_IDENTITY     own (default: your gh or glab login) or app (a GitHub App whose key the factory user holds)
  FACTORY_BOX          the runner: none (starts no run), srt (Anthropic's sandbox runtime) or vm (Docker with Sysbox)
  FACTORY_REPO         the project's clone on this host, an absolute path; the project file's clone
  FACTORY_DEFAULT_PROJECT  the project a command that names none acts on; agent-factory coordinator sets it (#382)
  FACTORY_EGRESS_IMAGE   the egress proxy's Squid image, name@sha256:<digest> (default: a pinned ubuntu/squid)
  FACTORY_UPSTREAM_PROXY at work: the corporate proxy, host:port, every box request leaves through
`;

export const INTERNAL: ReadonlySet<string> = new Set([
  "poll",
  "status",
  "ask",
  "grill",
  "handoff",
  "waiting",
  "approval",
  "request",
  "confirm",
  "dispatch",
  "review",
  "lint-edit",
  "edit-scope",
  "writer-scope",
  "coordinator-brief",
  "coordinator-turn",
  "app-token",
]);

export function helpText(options: { readonly help?: boolean; readonly all?: boolean }): string {
  const all = options.help === true && options.all === true;
  const blocks = HELP_COMMANDS.split(/\n(?=  \S)/).map((block) => block.replace(/\n*$/, "\n"));
  const internal = (block: string) => INTERNAL.has(block.trim().split(/\s/)[0] ?? "");
  const yours = blocks.filter((block) => !internal(block)).join("");
  const rest = all
    ? `internal: the coordinator's, the orchestrator's and the hooks'\n${blocks.filter(internal).join("")}`
    : "the coordinator's, the orchestrator's and the hooks' commands: agent-factory --help --all\n";
  return `usage: agent-factory <command>\n\nfor you:\n${yours}\n${rest}\n${HELP_TAIL}`;
}
