# 0029 · CI before the review, posted rounds only, and a cap on the wait for CI

Status: accepted 2026-12-05 (operator, #1004). Changes the order in ADR-0012 S4, and amends ADR-0012 S3 and ADR-0024.

## Context

ADR-0012 S4 fixed the order as ready check → review → gate, and said "CI green is not the trigger for review". Three
things followed in the code:

- Every new head paid for a full review, even when CI then failed it and the review's findings were thrown away.
- Every review outcome counted toward the 3-round cap, a reused verdict and an already-reviewed head included, while
  the review command counted only its posted summary notes. The two counts could disagree, and a ticket with one real
  finding and two CI fixes reached the cap and went to a person.
- A wait on CI had no end. A runner that is offline, or a project with no pipeline on `factory/*`, polled forever. And
  the quiet rule of ADR-0012 S3 released the claim in the middle of a long pipeline, with a "released" note on the
  change.

CI is cheaper than a model run, and it catches what it can catch before a reviewer reads the head.

## Decision

| # | decision |
|---|---|
| C1 | **CI runs before the review.** With a git host CI gate, a head that passed its ready check waits for its pipeline. A green pipeline starts the review; a red one goes back to the implementer as a CI round (ADR-0024 R2) with no review spent. A project whose gate is `local` keeps ready check → review → local verifier. |
| C2 | **A review round counts only when it was posted.** A reused verdict, a head already reviewed and a no-progress stop post no round, and their record line says `unposted`. The orchestrator's records and the review's own summary notes count the same rounds, against one cap of 3. |
| C3 | **A wait on CI has a cap.** `FACTORY_CI_WAIT_MINUTES` (default 120) is how long a head may wait for its pipeline after its ready check passed. Past it, the ticket goes to `needs-human` with a ping. |
| C4 | **A wait on CI is not quiet.** The quiet rule of ADR-0012 S3 never releases a claim while its head waits for CI; C3 bounds that wait instead. |

The rules are built in `src/core/dispatch/table.ts` (`ciFirst`, `ciWait`, `KEEPS_CLAIM`),
`src/core/dispatch/records.ts` and `src/core/review/step.ts`; the setting is in `docs/reference/settings.md`.

## Considered

| option | why not |
|---|---|
| review and CI side by side | the review still pays for a head CI rejects, and a rework then makes both run again |
| count every round, posted or not | a reused verdict costs no model run, so counting it ends a ticket early for work that was not done |
| no cap, and a person watches the board | an offline runner holds the ticket in silence; nobody is pinged |
| keep the quiet rule for a CI wait | a 20-minute pipeline gets a "released" note, and the next pass claims the change again |

## Consequences

- A ticket whose CI never reports goes to a person after the cap, not after the quiet minutes; set
  `FACTORY_CI_WAIT_MINUTES` above the project's longest pipeline.
- A review never reads a head with red CI, so a CI fix and a review fix come in separate rounds.
