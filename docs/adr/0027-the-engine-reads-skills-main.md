# 0027 · The engine reads skills main; a project moves its pin on config check

Status: accepted 2026-11-29 (operator, #922 Q1–Q5). Supersedes ADR-0020 item 2. Amends ADR-0026 E5.

## Context

The engine pinned chiyanram/skills by a full commit in `.github/rules-pack.json`. CI, `init` and `install-test` read
that commit, and the dev sessions loaded its tag. A pin move needed an eval proof bound to the plugin's hash
(ADR-0020 item 2), and `agent-factory eval pin` wrote it.

No pin move ever used the gate: `evals/pins/` never held a proof. The pin sat 56 commits behind skills `main`, so CI
tested rules that no new project would read. No other agent factory we compared pins an outside rulebook. A person who
installs a Claude Code plugin gets its marketplace's default branch, and moves on only when they run an update.

## Decision

| # | decision |
|---|---|
| M1 | **The engine reads skills `main`.** CI checks out skills `main`'s head, and `test/rules-pack.test.ts` checks that it holds each skill the engine names (P18). The dev sessions load the `chiyanram` marketplace with no `ref`. |
| M2 | **`init` pins each plugin at its marketplace's head that day**, as `plugin update` with no commit does. `install-test` checks that `init` pinned skills `main`'s head. |
| M3 | **A project keeps its own pin.** Each run still uses the store copy whose sha256 the pin holds, and refuses one that does not match. Only `agent-factory plugin update` moves it. |
| M4 | **A pin moves on `config check`.** `plugin update` shows the change, runs `config check`, then moves the pin. It needs no eval proof and takes no reason. |

## Consequences

- A skills change that the engine cannot read turns the next pull request here red. That red is true: it shows the
  break before a project moves its pin onto it.
- A rule change in skills can lower review quality with no check here. The skills repo evals its own changes. An eval
  pass here proves a change to this repo's reviewer inputs (ADR-0021), not a change to the rules.
- A project's runs do not change under it. Its operator moves the pin, and sees the change first.

## Rejected

- **Keep the pin and its proof.** No move used it, and it kept CI on rules that no new project reads.
- **A nightly canary at skills `main`, with the pin kept.** It shows a break, but nobody moves the pin on it.
- **Drop each project's pin too.** A run would then read a version nobody looked at, and could change between a
  ticket's runs.
