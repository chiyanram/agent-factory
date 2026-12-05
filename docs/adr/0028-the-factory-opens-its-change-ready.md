# 0028 · The factory opens its change ready, not as a draft

Status: accepted (operator, #988). Amends ADR-0012 S4 and S10.

## Context

ADR-0012 S4 ends the order with "a human undrafts and merges", and S10 says "Only a human undrafts or merges". So both
forge adapters opened each change as a draft, and GitLab merges no draft until a person marks it ready. The operator:
"I dont want draft as a thing that blocks".

No role, prompt or dispatch rule reads the draft flag. The safety comes from two other rules, and both stay: only a
human merges, and the gate is green at the head before the human is pinged. A change opens only after a START, and
above the tiny lane after an approval of the spec's hash, so the draft guards no spec stage either.

## Decision

| # | decision | from |
|---|---|---|
| O1 | **Order.** writer done → ready check (D12) → reviewer (ADR-0004) → gate → a human merges. The factory opens its change ready, not as a draft, so a merge never waits on a "mark as ready" step. CI green is not the trigger for review. | #988 |
| O2 | **Zero findings is not green.** The AI reviewer may block but never approve. Only a human merges. The rest of ADR-0012 S10 stands. | #988 |

The adapters are `src/core/forge/github.ts` and `src/core/forge/gitlab.ts`. `poll` still prints a change's draft
flag, so a person's own draft still shows.

## Considered

| option | why not |
|---|---|
| keep the draft, and mark it ready at gate green | it adds a forge write and a state to keep in step, and it guards nothing the gate does not |
| keep the draft, and a human marks it ready | a merge waits on a click that checks nothing |

## Consequences

- ADR-0012 S4 and S10 are read through this record.
- A ready change asks for review and notifies its reviewers when it opens, before the gate is green. The gate-green
  ping is still the one signal to merge.
- A CI that skips work on a draft runs it on every factory change: on this repository, `test-macos` on each change
  that touches code.
