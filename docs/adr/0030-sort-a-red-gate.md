# 0030 · Sort a red gate: infra runs again once, code goes to the implementer, canceled waits

Status: proposed (route map #998 D8; #873). Amends ADR-0024 R2.

## Context

ADR-0024 R2 says a fail is a fail: the factory never re-runs a red check, and every red goes back to the implementer
as a CI round. That holds for a test that fails, but every red reaches an implementer run today, including one the
code did not cause: a runner that died, a job no runner picked up, an OOM kill, a canceled pipeline. An implementer
run on such a red finds no cause in the code. Under R5 it stops `blocked`, or, worse, changes something to make the
red go away, and either way the ticket spends one of its 2 CI rounds on the infrastructure.

The git hosts say why a job failed. GitLab gives each job a `failure_reason` (`script_failure`,
`runner_system_failure`, `stuck_or_timeout_failure`, ...); GitHub gives each check run a `conclusion` (`failure`,
`startup_failure`, `timed_out`, ...). The runner prints the exit of the job's script as its last line. These are hard
signals: the host or the runner wrote them, not the code under test.

## Decision

| # | decision |
|---|---|
| G1 | **A red is sorted before any implementer run, on hard signals only.** `infra`: every failed job failed for the infrastructure: its host failure reason is not a script failure, or the runner's own last exit line names an exit the project file lists in `infraExit`, or the local verifier's record says `oom_killed`. `code`: a failed job is a script failure with an exit not listed. `unknown`: anything else (no reason, an unknown failure, a timeout once the script ran). The words of a test's output never sort a red. |
| G2 | **An infra red runs the gate again once, with no implementer run.** The factory records the re-run, then asks the git host to retry the failed jobs (a local gate's verifier runs again). It spends no CI round. A second infra red at the same head goes to the person, with the evidence. |
| G3 | **Code and unknown go to the implementer as before.** ADR-0024 R2 and R5 hold for them: a CI round with the log, and 2 CI rounds end in `needs-human`. |
| G4 | **A canceled pipeline waits for a person.** It starts no run. |
| G5 | **`infraExit` lives in the project file alone**, a list of exit codes from 1 to 255, none by default, like a quarantine (R3): no branch, team file, user file or rules pack chooses how its own red is sorted. A service that never turned healthy, or a timeout before any test ran, has no host signal of its own: the project's CI exits with a code it lists. |
| G6 | **A red after the merge is outside the factory.** The merged change is reconciled; nothing re-runs. |
| G7 | **The scorecard counts infra reds apart.** A merge's timeline line names the gate re-runs as `infraReruns`, apart from the CI rounds. |

The rules are built in `src/core/dispatch/red-gate.ts`, `src/core/dispatch/table.ts`, `src/core/dispatch/tick.ts`
and `src/core/process/infra-exit.ts`; the git hosts' `retryJobs` is in `src/core/forge/`.

**Today:** the box does not report an OOM kill to the local verifier yet, so no verifier record says `oom_killed`
until #1012 lands; the table already sorts one that does.

## Considered

| option | why not |
|---|---|
| keep R2 for every red | an implementer run on a runner that died finds nothing, and spends a CI round of the ticket's 2 |
| re-run every red once | a re-run turns a flaky test green by luck (ADR-0024's context); only a red the code cannot have caused runs again |
| sort on words in the log (`connection reset`, `No space left`) | a test can print any words; only the host's reason and the runner's exit line are written outside the code under test |
| re-run an infra red until green | a host that keeps failing hides a real outage; one re-run, then a person |
| `"gate": {"infra_exit": [...]}` | `gate` is already the string `forge-ci` or `local` in the project file; a top-level `infraExit` keeps that key as it is |

## Consequences

- ADR-0024 R2 reads through this record for an infra red and a canceled pipeline; for a code or unknown red it holds
  as written.
- A project whose CI waits for a service, or has a setup step that can time out, makes that step exit with its own
  code and lists the code in `infraExit`.
