# 0032 · The install on a shared Linux host: srt refused, the approvals out of the coordinator's reach, setup status as the host check

Status: proposed (#1018, from the decisions of route map #998, D9 and D13). Refines ADR-0012 S2 and S8.

## Context

The pilot runs the factory on an always-on Linux VM that more than one OS user shares: the person's own user, which
runs the coordinator, and a `factory` user that runs the orchestrator and the Discord door. ADR-0012 S1 and S2 already
say that on the VM the approvals belong to the `factory` user. Nothing in the code checked it. Three gaps showed:

- The `srt` runner's policy hides only the home of the user it runs as (`src/core/box/srt-plan.ts`). On a host that
  other people share, a run can read whatever they left readable.
- The orchestrator checked the coordinator's deny list, but not whether the coordinator's OS user could write an
  approval record by hand, or move the approvals folder away.
- No command checked that the host itself was ready: the Node the package needs, a user service manager for the
  services, Sysbox for the `vm` runner. The Discord door had no service unit; its how-to said "under your service
  manager", to check.

## Decision

| # | decision |
|---|---|
| V1 | **srt is refused on a Linux host that another person has an account on.** A person's account is one in `/etc/passwd` with a uid of 1000 or more, or a home under `/home`; system accounts, root and nobody are not. The srt probe refuses such a host and names the accounts, so no run starts, and `setup status` fails. Such a host runs the `vm` runner. macOS keeps srt as it is. |
| V2 | **The orchestrator refuses to start while the coordinator's OS user can write the approvals.** `coordinator.user` (`FACTORY_COORDINATOR_USER`, a locked key) names that user. Before a pass, `dispatch` reads its uid and groups with `id`, and refuses when the user is root, or owns, or may write through its group or the others bits: the approvals folder, a folder or record in it, a folder above it that is not sticky, the deepest folder on the path when the approvals folder is missing, or the Docker socket. Unset, nothing is checked, as on a laptop where one person runs everything. ACLs and sudo rules are not read. |
| V3 | **`setup status` is the host check; there is no second command.** It adds a line each for the Node the package's `engines` field asks for, on Linux a `systemctl --user` that answers, for the `vm` runner a `docker` with the `sysbox-runc` runtime, for the `srt` runner V1, and V2. It fails, exit 1, on any of them, and while lingering is off with a unit installed, since that unit would not start at boot. |
| V4 | **The Discord door is a user service like the loop.** `setup service door-discord` writes and starts its unit: `door discord`, started again a minute after a failed exit, never after a usage error, logged to `<factory home>/door/discord/door.log`. `door-discord` is the door's name there, never a project's. |
| V5 | **The `factory` user holds the factory home and runs both services; the git host bot is a person's setup.** Its factory home holds the approvals, the model token and the door's token, and its `glab` login is the bot account's (ADR-0012 S14). Node is installed for it alone. Creating the bot account, its role, the protected default branch and its token are a person's steps on the git host ([Install on a Linux VM](../how-to/install-on-a-vm.md)), never code, and no command reads the token. |

## Consequences

- A laptop with one person and its services keeps srt. A Linux laptop with a second person's account cannot run srt
  until that account is gone, or the laptop runs `vm`.
- On the VM, `agent-factory setup status`, run as the `factory` user, says whether the host is ready. Its exit code is
  the check a person reads before the first run.
- V2 cannot see a coordinator's user that has passwordless sudo, or an ACL that grants a write. The how-to says to give
  that user neither.
- **Today:** the check of the git host bot (its role, and that it cannot merge the default branch) is a person's
  step. A check through the git host seam, for both adapters, is follow-up work on #1018.
