# 0035 · The same work resumes its own kept session; a new judgment starts fresh

Status: accepted 2026-12-07 (operator, #970: "Approve"; from #846 D1, D2, D4, D6). Amends ADR-0001, ADR-0012 S15 and
ADR-0022.

## Context

Every run starts fresh ([P2](../CONSTITUTION.md); ADR-0001: "never resume one"). An implementer run that asks a
question, and each fix round after it, loses what it read and rebuilds it from the records: the spec, the task and
the last run's own report. Each round pays for the same reading again, and the person who runs the factory called
that "not going to scale".

The rule came from the old fleet: always-on persona agents drifted over long sessions and lost context on a restart.
A run that continues one piece of work for a capped number of rounds is not that. ADR-0001's sources do not all
hold either: the HumanLayer daemon it cites resumes and forks sessions. The peers the factory compared resume the
same work: Optio resumes the session on "changes requested", capped at 10 rounds, and Agent Orchestrator types each
review comment into the live session.

The CLI keeps a session as one transcript file. Claude Code starts a session with a given id (`--session-id`),
resumes one (`--resume`), and keeps its sessions under `CLAUDE_CONFIG_DIR`, in `projects/<folder>/<id>.jsonl`. A
resumed run finds the transcript in any folder under `projects/`, and appends to the file it found.

## Decision

| # | decision |
|---|---|
| R1 | **The same work resumes its own session; a new judgment starts fresh.** The same work is one role on one ticket: an implementer's answered question and its fix rounds continue its work. A finder, a verify pass, a design review and every other judgment start fresh, so no run judges work in the session that made it. Which runs resume, and after how many rounds a run starts fresh again, is the orchestrator's choice in code (P1), not the run's. |
| R2 | **The host starts each run with a known session id and keeps its transcript.** The adapter starts the CLI with a new id and points the CLI's session folder at `.factory/agent` in the clone, which the branch cannot hold. After the runner stops, however it ended, the host reads the transcript from the clone and keeps it beside the ticket's run record and traces, `<home>/runs/<project>/<ticket>/sessions/<role>.jsonl`, 0600 in a 0700 folder, with `<role>.json` naming the CLI, the id, the runs the session holds and when it was kept. One session per role and ticket: the last run's. |
| R3 | **A resume puts the kept transcript back.** Before the runner starts, the host copies the kept transcript into the clone where the CLI looks, and starts the CLI with `--resume` and the kept id. A transcript that cannot be put back makes the run fresh, with the reason. |
| R4 | **The transcript is kept as a trace is.** Each line is scrubbed (P4), and a line that is not JSON, such as the half line a killed run left, is dropped. A transcript over 50 MB, or with no line, is not kept, and the work's older session goes too, so the next run starts fresh rather than from a session the last run moved past. A run whose CLI wrote no transcript, such as one whose runner never started, changes nothing kept. A failed keep never fails the run. A session not kept again for 30 days is deleted at the start of an orchestrator pass. One line in the run's trace says which session the run used and whether it was kept. |
| R5 | **Each CLI says whether it can resume.** The adapter's `can.resume` names the folder its CLI keeps sessions in, the environment that points the CLI there, and where a session's transcript is written and put back. Claude Code is the first. A CLI without `can.resume` runs fresh from the records, with no id, and nothing is kept. |
| R6 | **The runner's inputs gain the transcript (S15).** A resumed run gets a copy of its own work's earlier transcript, scrubbed, in the clone. The copy is writable, because the CLI appends to it; the kept copy stays outside the runner, and the host replaces it only from what the CLI wrote. It holds only what that work's earlier runs read and said, so a resumed run gets no input those runs did not have. |

**Today:** no run resumes: every implementer run starts fresh with a known id and its transcript is kept; #971 resumes
the implementer's session for an answered question and its fix rounds, with the cap.

## Considered

| option | why not |
|---|---|
| copy the transcript out during the run, so an OOM kill loses less | the CLI writes it into the clone as it goes, so the host reads it after an OOM kill, a stall or the time limit as well |
| a failed keep fails the run | the run's work is pushed by then; a lost session costs only a fresh next run, which is how every run works today |
| keep it with the change's records, `kept/<project>/<change>/` | a first run has no change yet, and a session spans many heads; the ticket's folder already holds the run record and the traces |
| copy it out of the runner's HOME through the runner seam | the seam copies only inside the clone, and a vm runner's HOME is in memory, so an OOM kill loses it |
| keep every run's transcript | a resumed run's transcript holds the earlier ones; the last one is enough |
| resume across roles, such as test-first into the implementer | each role's card gives other tools and rules; one role's session would carry another's instructions |

## Consequences

- P2 becomes "A run is fresh, or resumes its own kept session for the same work."
- A resumed run's context grows with each round. The cap on rounds in one session bounds it, and past the cap the
  next round starts fresh from the records.
- A bad run's session carries into the next round of the same work. The cap, and a fresh start past it, are the guard;
  a review never resumes, so a bad session never judges itself.
- The store is local to the machine that ran the work, as the run records are (P3). A ticket started on another
  machine starts fresh there.
- The design leans on four CLI behaviors: `--session-id`, `--resume`, a relative `CLAUDE_CONFIG_DIR` resolved from
  the folder the CLI starts in, and a resume that finds the transcript in any folder under `projects/`. Each was
  checked by hand against Claude Code 2.1.322; a change to one lands in the adapter alone.
