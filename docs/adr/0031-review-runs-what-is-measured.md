# 0031 · The review runs what is measured: one finder, one verify pass, one card

Status: proposed (#1011), from the decision on route map #998 (D7). Amends ADR-0004 (its 2026-11-09 amendment: the
lane's lens count, the test-integrity lens and the verify pass per kind).

## Context

ADR-0004, as amended, runs one finder per lens and a verify pass per kind of finding. In the code that meant:

- A bug or feature round ran up to three lenses, the test-integrity lens when an existing test changed, and then a
  verify pass on the rule model and another on the logic model: up to six model runs a round.
- The eval of the automated review (`evals/reviewer/`) never turns lenses on: it runs a project with no
  `review.lenses`, so no lens beyond the baseline finder has a measured gain. ADR-0004 itself rejected several
  reviewers for "no measured gain; more tokens".
- Every bug and feature ticket got a design review: a design-reviewer run and a verify run each round. The ticket
  process gives a bug a design only when an interface changes, so most bug design reviews read "none".
- Two verify instruction sets said the same thing in two ways: `prompts/review-verify.md` for the code review and the
  verify-pass role card for the design review.

## Decision

| # | decision |
|---|---|
| M1 | **One finder below the one-way door.** The tiny, bug and feature lanes run one finder: the lane's lens count is 1, and the test-integrity lens runs only with a one-way door, where every lens runs on the strongest model as before. A lens comes back to a lower lane one at a time, when an eval pass shows it adds findings no other finder reports. |
| M2 | **One verify pass below the one-way door.** It sorts every merged finding, rule and logic alike, on the logic model. A one-way door keeps one verify pass per kind. |
| M3 | **The design review follows the lane table.** It runs in feature and one-way door; in bug only when the spec writes a design (a `## Design` section that is not `none`), which a bug spec does only for an interface change; never in tiny. |
| M4 | **One verify card.** Both reviews read the verify-pass role card, `prompts/roles/verify-pass.md`; `prompts/review-verify.md` is gone. A code review's verify pass reads the card's body, as the design review does, and the card is the reviewer input the eval proof checks. |

## Why

- The eval is the only measure of a review change (ADR-0021). A default should be what it measures, and the eval's
  rounds become exactly the default: one finder and one verify pass.
- A design review of "none" spends two model runs and finds nothing to review.
- Two cards for one role drift apart; the verify-pass card already named both steps.

## Alternatives rejected

| option | why rejected |
|---|---|
| keep three lenses and turn them on in the eval | no lens has shown a gain yet; it would make every eval pass several times dearer before one does |
| one verify pass on the rule model | logic findings are the ones a weaker model dismisses wrongly; the verify pass is where a false Act on is stopped |
| a new `## Facts` line for an interface change in a bug | every spec already written would fail its check; the design section already says whether there is a design to review |

The rules are built in `src/core/lane.ts` (`DEFAULT_LANES`, `needsDesignReview`), `src/core/review/lenses.ts`
(`pickLenses`), `src/core/review/verify.ts` (`verifyAll`) and `src/core/review/settings.ts` (`reviewPrompts`).
