# Run the loop as a service

`agent-factory dispatch <project> --service` keeps the orchestrator loop listening
([the orchestrator](../reference/orchestrator.md)), but a person still has to start it after each reboot. One command
installs it as a service of your own user, so it is back after a reboot and after a failed exit. It needs no root and
writes no script.

## Install

Run it as the OS user that runs the orchestrator, in a shell where `agent-factory dispatch <project>` already works:

```bash
agent-factory setup service <project>
```

```text
setup service <project>
  ask the service manager      systemctl --user (Linux), launchctl (macOS); no answer: refused, nothing written
  read the settings            the file layers only, as the service will read them; a bad setting: refused
  write the unit               mode 600 in a 700 folder; the runs folder and the log, private the same way
  start it                     Linux: daemon-reload, enable, restart
                               macOS: bootout, wait until the old one is gone, bootstrap
  say                          the unit, the log, each setting it will not see, lingering (Linux)
```

| | Linux | macOS |
|---|---|---|
| The unit | `~/.config/systemd/user/agent-factory-<project>.service` | `~/Library/LaunchAgents/dev.agent-factory.<project>.plist` |
| Starts | at boot when lingering is on, else at your login | at your login |
| After a failed exit | again after `poll.minutes` | again at once when it ran longer than `poll.minutes`, else `poll.minutes` after it started |
| After a usage error (exit 64) | not again | as after a failed exit |

On macOS the wait is launchd's: it holds back a start that comes sooner than `poll.minutes` after the last one. The
loop ends only after three failed passes, `poll.minutes` apart, so a broken setup still runs at most one pass per
`poll.minutes`.

The unit runs `dispatch <project> --service` with the `node` and the `agent-factory` file of this install, and
appends to `$FACTORY_HOME/runs/<project>/loop.log`. It carries two variables, `FACTORY_HOME` and the `PATH` of the
shell you installed from, so the loop finds `git`, `gh` or `glab` and the agent CLI as that shell does. It holds no
token and no setting.

Run the command again after you upgrade `agent-factory`, move `node`, move the factory home or change
`poll.minutes`: it rewrites the unit and restarts the service.

A path the unit cannot hold is refused before anything is written: a line break or another control character in
any of the paths, and on Linux a quote or a backslash in the path of `node`, which systemd will not run.

When a step after the write fails, the command says the unit is written and may not be running, and exits 1. Run it
again once the cause is fixed, or remove the unit.

The unit is named by the project alone. Installing the same project from a second factory home replaces the first
home's unit, and the command says so.

## Settings the service does not see

A service has no shell, so it reads the settings files and none of your shell's settings variables: no `FACTORY_*`
variable but `FACTORY_HOME`, and none a settings key reads under another name, such as `NODE_EXTRA_CA_CERTS`. Install
names each variable whose value the service would lose:

```text
agent-factory setup service: warning: set only in this shell, so the service does not see: FACTORY_POLL_MINUTES (key poll.minutes); put each key in the project file: agent-factory config set ledger <key> <value>
```

Move each one into a settings file ([settings layers](../reference/settings.md)), then run `setup service <project>`
again. A variable with no settings key, such as `FACTORY_GH`, is named on a line of its own. On Linux a drop-in holds
it, and outlives a rewrite of the unit:

```bash
systemctl --user edit agent-factory-<project>.service
```

```ini
[Service]
Environment="FACTORY_GH=/opt/gh/bin/gh"
```

**Today:** on macOS a variable with no settings key has no place the service reads.

## Lingering (Linux)

A user's services stop when the user logs out and do not start at boot, unless lingering is on for the user. Only
root can turn it on, so `setup service` never does; it prints the command for a person with sudo:

```bash
sudo loginctl enable-linger <uid>
```

Run it once per user. `setup status` says whether lingering is on, and fails while it is off with a unit installed.

## Check

```bash
agent-factory setup status
```

```text
service ledger: installed; its loop is running (pid 4242)
service: lingering is on for this user, so its services start at boot
```

The line is read from the loop's own lock, so it is true for a loop a door or `start` began too. A unit that serves
another factory home says so and reads no lock. `agent-factory status <project>` shows when the last pass ran, and the
log is `$FACTORY_HOME/runs/<project>/loop.log`. The service manager has its own view:
`systemctl --user status agent-factory-<project>.service`, or `launchctl print gui/<uid>/dev.agent-factory.<project>`.

An installed service whose loop is not running is waiting to start again. The log says why it ended: three failed
passes, another loop holding the project's lock, or a usage error. When the log says nothing new, the service manager
could not start it at all, for example after `node` moved: its own view says why, and running `setup service
<project>` again writes the paths of this install.

## The Discord door

The Discord door installs the same way, under the name `door-discord`, as the OS user that runs it:

```bash
agent-factory setup service door-discord
```

It reads no project file, runs `agent-factory door discord`, starts again a minute after a failed exit and appends to
`$FACTORY_HOME/door/discord/door.log`. `setup status` shows what the service manager says of it, since the door
holds no lock. `door-discord` is the door's name here, never a project's. On a shared Linux host both run as the
`factory` user ([Install on a Linux VM](install-on-a-vm.md)).

## Remove

```bash
agent-factory setup service <project> remove
```

It asks the service manager, stops the service, then removes the unit and has the service manager forget it. When the
service manager does not answer or cannot stop the service, the unit stays and the command exits 1, so a loop is
never left running with no unit. With none installed it says so and exits 0. A run in flight is not lost: the next
`dispatch` carries on from the records.
