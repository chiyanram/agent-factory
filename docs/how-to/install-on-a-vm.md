# Install on a Linux VM

For an always-on Linux host that works a project's tickets unattended. The orchestrator and the Discord door run as
services of a separate `factory` OS user, each run starts in the `vm` runner under Sysbox, and your own user stays out
of reach of the approvals and the tokens ([ADR-0032](../adr/0032-the-vm-install.md)).

```text
your user                       sudo for the steps below; the coordinator, if one runs on this host
factory OS user (no login)      Node 26, agent-factory, the factory home: approvals, model token, door token,
                                the git host bot's glab login
  agent-factory-<project>.service       dispatch <project> --service
  agent-factory-door-discord.service    door discord
Docker + Sysbox                 one vm runner per run, docker run --runtime sysbox-runc, never --privileged
```

Each step is a person's. Run them in order, as your own user with sudo. No step prints a token.

## 1. Docker and Sysbox

Install Docker Engine from Docker's own apt repository, then Sysbox from its
[install guide](https://github.com/nestybox/sysbox/blob/master/docs/user-guide/install-package.md). Check that Docker
lists the runtime:

```bash
sudo docker info --format '{{range $name, $_ := .Runtimes}}{{$name}} {{end}}'
```

The line must name `sysbox-runc`. Without it the runner refuses to start ([Set up identity](set-up-identity.md)).

## 2. The factory user

```bash
sudo useradd --system --create-home --shell /usr/sbin/nologin factory
sudo chmod 750 /home/factory
sudo usermod -aG docker factory
```

The `docker` group can start any container, so it is root on this host: the `factory` user needs it to start runners.
Never add your own user to it, or to the `factory` group, and never give the coordinator's user passwordless sudo:
each one would let it write the approvals, and only the Docker socket is a thing `setup status` can see.

## 3. Lingering

A user's services start at boot only when lingering is on for the user:

```bash
sudo loginctl enable-linger factory
```

Every later step runs as `factory` through one prefix. It sets the `PATH` of the Node in step 4 and the runtime folder
`systemctl --user` needs, since `sudo` gives neither:

```bash
F="sudo -u factory -H env PATH=/home/factory/.local/bin:/home/factory/.local/node26/bin:/usr/local/bin:/usr/bin:/bin XDG_RUNTIME_DIR=/run/user/$(id -u factory)"
$F systemctl --user show-environment
```

The second line prints the user manager's environment. An error means lingering is not on yet.

## 4. Node 26, for the factory user only

Download the Linux x64 tarball from [Node's v26 releases](https://nodejs.org/dist/latest-v26.x/), check it against
that folder's `SHASUMS256.txt`, then unpack it into the factory user's home:

```bash
sudo install -d -o factory -g factory -m 700 /home/factory/.local
sudo tar -xJf node-v26.*-linux-x64.tar.xz -C /home/factory/.local
sudo mv /home/factory/.local/node-v26.*-linux-x64 /home/factory/.local/node26
sudo chown -R factory:factory /home/factory/.local/node26
$F node --version
```

## 5. agent-factory

Install a pinned release for the factory user ([Install a pinned version](install.md)), into its own prefix:

```bash
$F npm i -g --prefix /home/factory/.local https://github.com/chiyanram/agent-factory/releases/download/v<version>/chiyanram-agent-factory-<version>.tgz
$F agent-factory --version
```

## 6. The git host bot

On GitLab, follow [Set up identity, GitLab](set-up-identity.md#gitlab): a service account with the **Developer**
role, the default branch protected so that only Maintainers merge and no one pushes, and a token with the `api` and
`write_repository` scopes. Then store the token in the factory user's `glab` config, at glab's own prompt:

```bash
$F glab auth login --hostname <gitlab host>
```

The token stays in `/home/factory/.config/glab-cli`, which your user cannot read. Never put it in a variable. The
factory adds three labels to changes: `agent::claimed` (or `FACTORY_CLAIM_LABEL`), `needs-human` and
`waiting:operator`. GitLab makes a label the first time it is added; make them first to pick their colours.

**Today:** that the bot cannot merge is not checked by any command. Check it on the project's protected branches page.

## 7. The project, the tokens and the runner

```bash
$F agent-factory init
$F agent-factory setup claude
$F agent-factory setup door-discord
```

`init` writes the project file in the factory home; answer `vm` where it asks where runs run, which it saves in
`/home/factory/.factory/user.json`. `setup claude` and `setup door-discord` take each token at a hidden prompt ([Set
up the Discord door](set-up-discord-door.md) has the bot's steps). Build the runner image:

```bash
$F agent-factory box build <project>
```

Then list what the project's build downloads in the project file's `cache` section, add the hosts it downloads from
(the Maven, Gradle and npm registries, and the image registries) to `egress.allow`, and fill the project's dependency
cache once. Every run reads that cache read-only, so a second run downloads only what its branch adds, and a pass fills
it again on its own when a file in `keyFiles` changes on the default branch
([ADR-0034](../adr/0034-a-per-project-dependency-cache.md)):

```json
"cache": {
  "warm": [["./gradlew", "--no-daemon", "dependencies"]],
  "images": ["postgres:16-alpine", "testcontainers/ryuk:0.11.0"],
  "keyFiles": ["gradle/libs.versions.toml", "gradle/wrapper/gradle-wrapper.properties"]
}
```

```bash
$F agent-factory box cache <project>
```

Run the same ready check twice to see it work: the egress proxy's log shows no request to a dependency host on the
second run.

When the coordinator runs on this host as your own user, name that user in the same file, so the orchestrator refuses
to start while it can write the approvals, and `setup status` shows the check:

```bash
sudoedit -u factory /home/factory/.factory/user.json
```

```json
{ "runner": "vm", "coordinator": { "user": "<your user>" } }
```

## 8. Install the services

```bash
$F agent-factory setup service <project>
$F agent-factory setup service door-discord
```

Each writes a unit in `/home/factory/.config/systemd/user/`, then enables and starts it ([Run the loop as a
service](run-as-a-service.md)).

## 9. Check

```bash
$F agent-factory setup status; echo "exit $?"
```

Exit 0 means the host is ready: the Node, the user service manager, Sysbox, the tokens, both services, lingering,
and, with `coordinator.user` set, the approvals out of that user's reach. A failed line names its fix. Then prove the
runner on a real Docker: [Check the runner](check-the-runner.md) and `$F agent-factory egress check <project>`.

What only a run on the host proves, and no test here does: a runner starts under `sysbox-runc` and runs Docker inside
it, and both services are back after `sudo reboot` (`$F systemctl --user status agent-factory-<project>.service
agent-factory-door-discord.service`).
