# The build path

How an approved ticket becomes a pull request ready for a human to merge, which steps code checks and which the model
only claims, and what is decided next. The full decision table is code: `src/core/dispatch/table.ts`; the
coordinator's view of it is in [the orchestrator reference](../reference/orchestrator.md#the-decision-table-and-the-loop).

## The path

```text
 START (+ approval) ──▶ orchestrator loop ──▶ test-first (bug lane*) ──▶ implementer
                        a human's command starts it;                     │ first push: the host opens the PR, ready
                        it ends when nothing is in flight                ▼
                                            ready check ──▶ QA (feature, one-way door**) ──▶ ready check at QA's head
                                                                                                   ▼
                                            git host CI ──▶ automated review ──▶ ping ──▶ human merges
                                            fails, or red CI, or Act on: a rework run, at most 3 posted review rounds,
                                            then a human; CI not done after FACTORY_CI_WAIT_MINUTES: a human
```

With a `local` gate there is no git host CI to wait for: ready check → automated review → local verifier → ping.
A head CI rejects costs no review (ADR-0029).

\* By default only the bug lane starts with a failing test (ADR-0007). The engine's lanes set it per lane
with `testFirst`; the engine reads that property, never the lane's name (#417).

\*\* By default the feature and one-way door lanes get a QA run, once, after the ready check passes at the
implementer's head. The engine's lanes set it with `qa`, read the same way.

| step | what it does | checked by code |
|---|---|---|
| orchestrator loop | one pass of the decision table every `FACTORY_POLL_MINUTES`; no cron; it ends when no ticket is in flight, or keeps listening with `dispatch --service`; caps hold before each run | yes |
| lane | tiny, bug, feature or one-way door; checked on the spec's planned files before the build and on the real diff after; only ever raised | yes (`src/core/ready/lane.ts`) |
| test-first | in a lane whose `test_first` is set (bug by default), one commit with a failing test before the fix | the commit exists; **Today:** not that the test fails on the base and passes after |
| implementer | builds on a fresh runner; ends with `done` and evidence rows, `asked`, or `blocked`. It never edits the design: each change of a type, signature or file placement is a `deviations` entry, which the host posts as one `[writer] DEVIATION:` note (ADR-0018). It may add `approach`, why it built it this way, and `open`, what it did not fix and what was unclear; the host keeps both on the run record, and the next rework, CI or merge run on the change gets them, with the run's `pr.md`, after its task (`src/core/writer/last-run.ts`); the review gets none of it | the report's shape (`src/core/report.ts`). **Today:** a deviation that changes what an AC observes must be an `asked`, but only the role card says so |
| QA | writes tests from the spec's acceptance criteria alone, each named with its `AC-n`: its input is the spec and the code at the head, never the implementer's report, task, transcript or PR body. It may edit only the project's test files (`ready.testFiles`). API and browser tests go where the project's CI runs them | yes: what it is handed (`src/core/writer/step.ts`), and a hook in the run and the host check after it block any other edit (`src/core/writer/scope.ts`) |
| cleanup | tidies the branch's own lines, re-runs the evidence, lists what would change behaviour as `deferred` | **Today:** the engine starts no cleanup run: the implementer's done run goes straight to the ready check, and a person runs cleanup by hand. When a cleanup run does run, code does not check that it stayed inside the branch's lines |
| PR body | the engine's lines, the deferred list, then the implementer's `.factory/pr.md`, cleaned | yes (`src/core/pr-body.ts`) |
| ready check | re-runs every evidence row at the head (under a `forge-ci` gate only the read-only rows: a row that runs the build or the tests reads "proven by CI"), needs a row per `AC-n`, runs the test checks S1–S4; posts each row's re-run (exit code and last line) beside the result the implementer claimed | yes (`src/core/ready/rerun-note.ts`) |
| ready check at QA's head | first, every `AC-n` has a test QA added that names it; then every QA row runs at the base, with QA's tests laid over it, on a fresh runner (under any gate), and must fail there. Either one that fails stops for a person, who may waive it at that head (an AC that keeps behaviour the base already has); then the rows run at the head, and a QA test that fails there sends the implementer a rework run | yes (`src/core/ready/qa-head.ts`, `src/core/ready/red.ts`). **Today:** a row that fails at the base for a setup error, or one that needs the running stack, reads as red; a QA test the implementer later changes is not caught (#1034) |
| automated review | section 6 of the review's context pack holds the design and the factory's own deviation notes; a stranger's note with the same words is ignored | yes (`src/core/review/deviations.ts`) |
| rework | a fresh run with the failure as its task: a failed ready check, an Act on finding, red CI, a failed verifier | yes |

## Limits

- **Caps:** per run, per ticket, per project per day, and a share of a subscription window. A ticket at its cap goes to
  needs-human with what it spent. A day at its cap starts no new runs and sends one notice. Nothing is killed mid-run.
  `agent-factory init` writes a per-run, a per-ticket and a per-day dollar cap into the project file.
- **Stall:** a run streams its output; a run that prints nothing for 5 minutes is stopped and goes to a human with its
  last output (`src/core/writer/run.ts`). Time asleep does not count. A setting can only lower this time. While a
  Bash call runs in the foreground, the agent CLI prints a progress line every 30 s, so the implementer's environment
  keeps each Bash call in the foreground for up to 15 minutes (`src/core/agent/claude-writer.ts`): a long, quiet build
  is heard, not stopped.
- **Runner caps:** every runner has a memory, swap, CPU and process cap, and at most one heavy run (an implementer run,
  a ready check or a local verifier) runs per machine. A ready check or verifier the memory cap killed ends
  `oom_killed` and runs again with no implementer run (`src/core/box/limits.ts`, `src/core/dispatch/heavy.ts`).
- **Backoff:** a failed step waits 10 s, doubling, at most 5 minutes. The next-try time is kept in the run record.
- **Rounds:** 3 rework rounds, then a human.

## What is decided next

Decided, not built yet:

| change | why |
|---|---|
| a team may raise the stall time, up to 20 minutes | a quiet build (such as Maven) that runs past 15 minutes is moved to the background, and a run waiting on it is killed as a stall |
| jitter on the retry backoff | many tickets retrying at the same moment |
| a human may lower a raised lane only through `agent-factory waive`, with the reason on the ticket | today no way is defined |
| the engine checks that the test-first run's test fails on the base before the fix (#675), as it does for QA's tests; a revert check; tests are read-only while fixing; a new test passes k times in a row | today these are rules in the role cards only |
| the engine checks that cleanup stays inside the branch's own lines, and runs the tests that cover them | today this is a rule in the cleanup card only |
| a human's review comment marked `/act` becomes an Act on item for the next rework run | today human comments never reach the implementer |
