# agent-factory design

This page says what agent-factory is, how a ticket goes through it, and its parts. What is still to build is in
[the roadmap](roadmap.md). Words are defined in [GLOSSARY.md](../../GLOSSARY.md). Decisions and their reasons live in
`docs/adr/`, and this page points at them. When this page and an ADR disagree, the ADR wins and this page is fixed.

## 1. What it is

agent-factory is a software factory. Its engine takes a ticket a human started, and turns it into a PR, safely and
with no one watching. A human then merges it.

- **It runs alone.** With no plugin installed, it uses its own small built-in process and review rules.
- **Standards and process plug in.** A project adds its own repo files and normal Claude Code plugins
  (`name@marketplace`), listed in the project's settings. The rulebook (`rulebook@chiyanram`) is one such plugin, not a
  dependency.
- **Safety stays in the engine.** No plugin, connector or settings layer can switch off any of these:
  - the runner's isolation;
  - the push guards;
  - the test checks;
  - the approval floor;
  - "a human merges".

[The factory stack](factory-stack.md) places these parts on a common map of a software factory, and names what is
still missing.

Rollout order: a small personal project (the ledger, #62), aruvii, the operator's work laptop, work colleagues, then
anyone. An RCA agent for work comes later, on the same engine.

## 2. Rules that never change

The principles, P1–P21, live in [the constitution](../CONSTITUTION.md), each with why and how it is checked. This page
does not repeat them.

## 3. How a ticket goes

```text
human START ──▶ coordinator: research, ask, spec (+ design)           the engine checks the lane from the planned files
                   ▼
              design-reviewer ──▶ verify pass                         (lanes with a design review)
                   ▼
              human approval  ─────────────────────────────────────── (bug, feature, one-way door; tiny needs START only)
                   ▼
              test-first (bug lane) ──▶ implementer                    each a fresh run on a runner
                   ▼                       │ first finish: the host pushes and opens the PR, ready
              ready check: evidence rows re-run (forge-ci: CI runs the test rows) · every AC has a row · test checks S1-S4 · lane from the real diff
                   ▼
              QA (feature, one-way door), once: tests from the spec alone, named AC-n · its head's ready check: every AC named, every row red at the base
                   ▼
              git host CI green at the head (forge-ci gate; a code red goes back to the implementer, an infra red runs again once, no review spent)
                   ▼
              automated review: finder per lens ──▶ verify pass ──▶ act_on? back to the implementer (3 posted rounds max)
                   ▼
              gate (git host CI green · or the local runner's Verifier) ──▶ ping the human ──▶ human merges
                   ▼
              timeline record (engine, every merge) · retro run (only when a human starts it)
```

- **Two kinds of session** talk with the operator: one long **project coordinator** per project plans, routes, relays
  the operator's answers in their exact words (never an approval, an acceptance, a waiver or a push yes) and reports,
  and resets from `agent-factory handoff`, a note built by code from the board and the open maps; each ticket's work
  runs in its own fresh **ticket session**.
- **START** opens a ticket: the coordinator researches, asks, and writes the spec, plus the design and its review
  where the lane needs them.
  - Front doors for START: `agent-factory start`, `/start` in Discord, a spec PR.
  - If a `factory/<ticket>` branch already exists on the git host, START asks first. Several factories may work on one
    project, so a phase may run on one machine and the build on another. The build begins only where a human said
    START.
- **Approval** lets the build begin, in the bug, feature and one-way-door lanes. Tiny needs START only.
  - Any human may approve, never a bot. A team may name its approvers.
  - The approval binds one hash, the spec's, its `## Design` section included, and any edit makes it stale.
  - A one-way door lists each irreversible step, and the approval covers each one.
  - For team agreement, the developer opens a draft spec PR: the spec in its description, one empty commit. The PR's
    approval is the record (`via: "pr"`).
- **The orchestrator** carries the ticket from approval to the PR. The human's command starts a loop that carries
  their tickets and exits when none is in flight (`dispatch`, or `start` and `approve` in the background). By
  default nothing runs when nothing is in flight, and a loop never waits on a cap or a step that is not
  set up: it exits and says when to run it again. On a machine that works tickets all day, `dispatch --service` keeps
  the loop listening instead: it starts nothing by itself, and moves a ticket on the first pass after a person acted. A sleeping laptop stops the loop; `dispatch` again
  carries on from the records. `dispatch --once` is one pass by hand. Run one orchestrator loop per project:
  `dispatch` holds a lock per project and refuses to start a second loop for it.
- **Listening is not acting** ([P8](../CONSTITUTION.md#p8-a-person-starts-everything)). The coordinator in a Discord
  channel and the Discord door bot run all the time, but each only waits for a person's message: neither starts a run
  or spends anything on its own. The coordinator answers a person's message, the door writes a person's START or
  approval, and every build still starts from that START. The door bot is `agent-factory door discord`, and the
  coordinator in its project's channel is `agent-factory coordinator <project> --discord`, one bot and one session
  per project, with a thread per ticket made by hand. **Today:** it runs in a terminal; the service that keeps it up is
  #748, and the hand test #729 has not yet confirmed that replies land in their thread.
- **Extra tasks** (full retro, weekly clean-up, triage) are off until a human starts one. A schedule can be switched on
  per task later.
- **Lane:** tiny, bug, feature or one-way door.
  - The coordinator proposes it. The engine checks the planned files before the build, and the real diff in the ready
    check, and can only raise it.
  - One-way-door paths are a project setting.
  - A raise that needs an approval the ticket lacks stops and asks.
  - The engine acts on a lane's properties, never on its name.
- **Questions.** A run that needs a decision ends with an ask. By default it asks **every open question at once, in one
  numbered round**; each question carries 2 to 4 short choices and one recommended choice, so a person answers with
  taps, "1A 2B", or "accept all". The project setting `questions` can be `one-at-a-time` instead. Never a guess. The
  round goes to the front doors (terminal, Discord thread, spec PR). The answer goes **into the spec**, so an approval
  lane approves again.
- **Limits:** caps, stall, backoff and rounds: see [the build path](build-path.md#limits).

## 4. How the AI is kept from approving

- `agent-factory approve`, `start`, `waive` and `door` are on the coordinator's **deny** list, and the coordinator
  never runs in bypass-permissions mode.
- **One door seam** ([ADR-0023](../adr/0023-front-doors-are-engine-commands.md)). Every front door is an engine command
  that writes a person's word through `src/core/door/`, never a plugin.
  - The write API takes `by` and `via` only from a person the door's own check vouched for: the terminal names the OS
    user, and the Discord door maps a Discord user id from an allowlist the `factory` user owns. A door cannot hand the
    core a name it did not check, and there is no `--by` or `--via` flag. **Today:** the terminal door and the Discord
    door (`agent-factory door discord`) are built, and the web app comes last (#714, #715).
  - It refuses inside a model run: where `CLAUDECODE` or the agent adapter's `AGENT_FACTORY_MODEL_RUN` is set. A model
    can change its environment, so this backs up the walls below and is not one.
  - Every door reads the same board lines (`src/core/door/read.ts`).
- The deny list also covers:
  - the user and team settings;
  - the plugin list;
  - the START and approval records;
  - the project home;
  - local rubric folders.
- On the VM, START and approval files are written only by the separate `factory` OS user.
- The Discord factory bot is code only, with no AI.
  - It runs as its own OS user, with its token in a 0600 file, and connects out with no open port.
  - Bots are refused, and a bot cannot press another bot's button.
  - A Discord user id maps to a person for `by`.
- The shared copy of an approval on the git host is for visibility only. It never starts anything, and it is trusted
  only when the project's factory bot posted it.
- **Accepted risk:** on a laptop the AI runs as the developer, so the deny list is not a wall.
  The human merge review stays the hard gate. Signed approvals come later.

## 5. The parts

```text
 ┌──────────────── ENGINE (this repo) ───────────────────────────────────────────┐
 │ orchestrator (fixed flow) · run records · lock · host push guards              │
 │ START + approval records · test checks · lane check · approval floor           │
 │ caps, stall, backoff · settings in layers · enforces each role card's frontmatter│
 │ front doors on the door seam: terminal · Discord bot · web app (ADR-0023)      │
 └──────▲────────────────────────────────▲──────────────────────────────────────────┘
        │ connectors (2+ real choices)          │ plugins, per project (locked key, pinned)
   approval    terminal · Discord · spec PR · Jira│   "plugins": ["rulebook@chiyanram", ...]
                                                  │   plus the repo's own files on the default branch:
   gate        local runner · Verifier · CI       │   AGENTS.md, CLAUDE.md, .claude/rules, .claude/skills,
   agent CLI   claude · copilot                   │   a review-only file
   runner      vm (Sysbox) · srt (work laptop)    │
```

**Plugins.** A project lists its plugins in its settings by `name@marketplace`.
- **The list is pinned and locked.** Each plugin is pinned by version and hash. The list is a locked settings key, so
  a user layer cannot drop or swap a plugin.
- **Updating is deliberate.** An update shows the change, runs `config check`, and then moves the pin. **Today:** it
  runs no eval set ([Plugins and role cards](plugins-and-roles.md#what-is-decided-next)).
- **One ticket, one set of versions.** Run records carry the hash of the spec, the design, each plugin and each rubric
  used, so an update applies to the next ticket only.
- **A plugin gives skills only** ([ADR-0026](../adr/0026-the-engine-owns-its-process.md)). The engine names a skill
  and never a file inside it, so a change to a skill's files cannot stop a run. Decided: plugins add rules only, and
  their rule IDs carry the plugin's name ([Plugins and role cards](plugins-and-roles.md#what-is-decided-next)).
  **Today:** their rule IDs carry no plugin name.

**The engine owns its process**: the lanes, the review baseline and one role card per role (`prompts/roles/`). No
plugin replaces them.
- **The approval floor:** no lane above tiny runs without an approval.
- **The roles:** coordinator, design-reviewer, test-first, implementer, cleanup, QA, finder, verify pass, retro and
  onboarder. **Today:** the engine starts no cleanup run; a person runs cleanup by hand.
- **A role card's frontmatter**: the engine enforces `role`, `tools` (with an `Edit(…)` path scope), `must_not_see`,
  `hand_off` and `enforced_guardrails` (IDs from a closed list); `input`, `steps` and `skills` are text the model reads ([Plugins and role cards](plugins-and-roles.md#what-a-role-card-controls)).

**Connectors** are the engine's swappable parts (ADR-0014). Each has a dry mode that shows what it would write and writes
nothing. Each passes the shared test kit, `agent-factory plugin test`: the handshake, its fixtures, bad input and an unknown op,
one JSON object on stdout, no declared env value or token in an answer, and each write's text reaching its CLI whole
([Connectors](../reference/connectors.md)).

**The agent CLI** is no connector: it decides the trust boundary of a model run, so its adapter lives in the engine,
like the git host seam ([ADR-0022](../adr/0022-agent-cli-adapter-in-core.md)). `src/core/agent/` builds each run's
argv and environment, reads its answer, and stops it at its time limit. It also reads the provider's usage-limit refusal
and its reset time from what the CLI printed, so the orchestrator parks the ticket until the reset instead of handing it to a
person ([the reference](../reference/orchestrator.md#the-providers-usage-limit)). An implementer run's tools, deny list and edit hook
come from its role card's guardrails. **Today:** the coordinator still builds its own argv (#691).

**The fixed contract** the engine keeps, whatever the plugins:

| item | what it holds |
|---|---|
| spec | intent · lane · acceptance criteria (numbered `AC-n`, [Spec, design and project knowledge](spec-and-knowledge.md)) · design link · out of scope · planned files (optional) |
| report | `.factory/report.json`: `done` with evidence per AC (and an optional `deferred` list), `asked` with questions, or `blocked` |
| PR body | the engine's own lines (spec hash, approval, deferred list), then `.factory/pr.md`, written by the implementer and posted by the host only through the cleaner, which also scrubs anything shaped like a secret (ADR-0012 S13; P4); one that holds a model token is never posted and refuses the push (`src/core/secret-scan.ts`) |
| approval record | ticket, spec hash, by, via, at (an older record's design hash reads through a mapping); also START and test-change records |
| evidence row | criterion · command · result |
| finding | id, lens, axis, kind, file, line, rule, category (bug, security, test_gap…), severity (blocker, warning, nit), grade (how strong the proof is: `cited`, `walked` or `ran`), evidence (the proof itself), finding (the plain description), fix; the finder gives all but the lens, which the engine adds |
| verdict | id, bucket (`act_on`, `consider`, `noted`, `dismissed`), why |

**Tests are judged twice:**
- **The engine's test checks** stop a removed test, an added skip, fewer assertions or a changed judge file (S1–S4).
  A human may clear one with a waiver scoped to the head; a new head re-checks only the new interdiff.
- **A test-integrity lens** reviews every other edit to an existing test in a one-way door; below it the one finder's
  `code` skill covers them.

**Project knowledge.** Each part does what it is good at:
- **structure:** a repo map built at run time, never stored;
- **meaning:** `glossary.md`, with avoid words, plus the decision records;
- **commands and gotchas:** `brief.md`, written once by the onboarder, which writes only to the project home, and
  reviewed by a human;
- **lessons:** proposed by the retro and accepted by a human.

These live in the project home. Existing `AGENTS.md` and `CONTEXT.md` files are linked, never copied. Nothing that
rots, such as counts, goes in, and every `file:line` is checked again on each run.

**Spec home** is a setting (`specStore`, [Settings](../reference/settings.md#settings)):
- a local folder, which is the default and what work uses (`local`);
- the issue on the git host, for personal projects (`issue`, #381): its body is the spec, hashed the same way, so an
  edit to the issue makes the approval stale; the approval itself stays local;
- a shared place, or Jira, later;
- a repo commit, for personal projects that opt in.

**Runners.**
- **`vm`** on personal projects and aruvii: Sysbox, with its own Docker and Squid egress.
- **`srt`** on the work laptop: no Docker; container tests run on git host CI.
- The host Docker socket is never mounted.
- The egress allowlist refuses git host names.
- Each `vm` project has one dependency cache (Gradle, Maven, npm, test images as tars), filled only by a setup step
  with the run's network and mounted read-only in every run
  ([ADR-0034](../adr/0034-a-per-project-dependency-cache.md)). **Today:** `srt` keeps none (#1057).

**Toolchains: the project declares, the runner provides.** The hybrid model:

| part | model | in agent-factory |
|---|---|---|
| engine | Jenkins-like: defaults, layered config, plugins | built-in defaults, the settings layers, connectors and plugins pinned by hash |
| shared config | Renovate-like presets | the team layer, pinned by commit |
| toolchains | GitHub Actions and devcontainers: the project declares, the runner provides | the repo's `mise.toml`, `.tool-versions` or `.sdkmanrc`; `srt` allows back the detected manager's install folders read-only (mise, SDKMAN!, asdf, nvm) plus `srt.readOnly`; `vm` builds them into `box.Dockerfile` |

- The home stays hidden (#114). A folder allowed back is read-only, under the home, never the home itself, and never a
  credential path or a folder that holds one. A manager's config and shims never come back.
- Each folder allowed back is a risk line in `setup status`.
- Rejected for now: Nix or devbox, too heavy for colleagues to adopt.

**Work setup.** A company proxy and CA, a package mirror, the allowed models, and a separate home (`~/.factory-work`)
so work and personal logins never mix.

**Settings.** Three layers, all outside the repo: team, then project, then user, with env vars as a machine layer.
- **Every key has a class:**

  | class | rule |
  |---|---|
  | ladder | the strictest value wins |
  | cap | the lowest value wins |
  | allow-list | team entries stay |
  | deny-list | all layers add |
  | locked | the highest layer wins |
  | preference | the lowest layer wins |
- Safety keys only get stricter in a lower layer.
- An unknown key is an error.
- The commands are `config show`, `config check` and `team update`.
- `agent-factory init` writes the user layer and the project file from one guided round (#369). The project's
  identity, its git host, its project there and its clone, lives in the project file; their variables still win.

**Audit.** Every action in the run records names the agent's role, the human who started the ticket, and the run id.
Each run keeps its whole output as a trace beside the ticket's records for 30 days, scrubbed, named on its record
line (#487).
An implementer run also keeps its session there, scrubbed, so the same work's next run can resume it; a review never
resumes one (ADR-0035).
