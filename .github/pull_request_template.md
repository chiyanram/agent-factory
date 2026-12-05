Why: <the reason for this change, in one sentence>. Spec: #<the approved spec; in the tiny lane, the ticket>

Breaking change: <no; or yes, and what callers must change. A yes also takes "!" after the title's scope and a "BREAKING CHANGE:" footer above the Closes line>
Rollback: <revert this PR; no data changes. Or how to switch it off>
Where to look: <one to three places where a mistake would cost most>

## Change

<the shape of the change, before its lines. For a change in behaviour: a `diff` block of the call tree, the control flow or pseudocode, with one short line above each block. Then the tree of changed files, each marked A, M or D with its part in a few words. Use text blocks, which read in `git log`; one Mermaid diagram at most, when the order between parts is the point. For one file, a single "Change:" line>

## Evidence at <commit>

<Before: what `main` does, as output or the failing test. After: the same at this commit. Or "no behaviour changes">

| criterion | command or test | result |
|---|---|---|
| <AC-1, as the spec words it> | <the test by name, or the command> | <passed> |

## Checklist

- [ ] Lane: <tiny, bug, feature or one-way door>, because <why>. A one-way door adds a "## One-way door" section.
- [ ] Tests: <the vitest tests added or changed, each failing without the change; or none, and why>
- [ ] Docs: <the pages of `docs/` and `prompts/coordinator.md` changed, and each **Today:** note; or none, and why>
- [ ] Lint: `make lint` and `make test` green; no disable comment; `scripts/lint-baseline.json` not raised
- [ ] Rules pack and evals: <`make test` with `FACTORY_RULES_PACK` set, or the eval pass of a review input; or neither touched>
- [ ] Health: <`make garden-pr` shows no module worse; or which got worse, and the refactor ticket>

Closes #<ticket>
