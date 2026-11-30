# Connectors

Every outside tool is reached through a connector ([ADR-0014](../adr/0014-plugin-model.md), #134). A connector is an
executable: `<exe> describe` prints one JSON object (its protocol, capabilities, declared writes, the env names it
needs, and the programs it runs by name, `cli`), and `<exe> call` reads one JSON request on stdin and prints one JSON result, a sealed case of that
capability, on stdout; its logs go to stderr. The core runs it with no shell, in a process group of its own that the
timeout, the output cap and the end of the call kill whole, and with only `PATH`, `HOME`, `LANG` and the names it
declared. A connector may not declare a model or cloud login, a git host token, a `FACTORY_*` setting or a loader
variable (`LD_*`, `DYLD_*`, `NODE_*` and the like); each uses its own CLI's login (`src/core/plugin/`).

The core speaks protocol 2 and still reads protocol 1. A protocol 2 git host connector gives each open change's
`mergeable` and answers the `waiting` read. A protocol 1 one may leave `mergeable` out, which reads as unknown, and may
answer `waiting` unsupported, which reads as no waiting session.

A connector is the folder its file sits in. `plugin add` takes the sha256 of every file in that folder, copies the
folder into `$FACTORY_HOME/plugins/<sha256>/` (mode 700) and records it in `$FACTORY_HOME/plugins.json` (mode 600);
every call hashes the copy again and runs it, so a change to your own folder after review changes nothing. A file or
folder that someone else could write to, or a symlink inside the folder, is refused.

| command | does |
|---|---|
| `agent-factory plugin add <path\|name>` | inspects a connector and pins it, as above; a name is a connector bundled with the package, and nothing is fetched from the network. A name already added is refused: use `update` |
| `agent-factory plugin update <name> [<sha256>]` | runs the test kit on the connector's folder as it is now and shows its hash and the writes it adds (exit 3, nothing recorded); with that hash, records it, if it is still the same |
| `agent-factory plugin test <path\|name>` | the contract test kit: handshake; each `fixtures/<capability>/<case>.in.json` against its `.out.json`, for declared capabilities only; bad input; an unknown op; one JSON object on stdout; a canary in each declared env name that must not come back; no token in any answer; and write fidelity: each write fixture's text (`input.text`, or a post in `input.post` or `input.body`, as the posting template renders it), and once more a tricky one, must reach the CLI byte for byte and whole (an argv word, stdin, or a JSON string that is the text itself), with no more calls than the fixture's `<case>.cli.json` lists answers. A connector that writes must name its programs in `cli` (never an interpreter such as `node`); the kit then runs every call with a recording fake of each first on the connector's `PATH`, answering from `<case>.cli.json`, so a named program is never the real one |
| `agent-factory plugin list` | the registered connectors, with their writes and hashes |

A connector's `PATH` is yours without relative folders and without folders others can write to. The coordinator may not
run `plugin` or edit `plugins.json` or the store (#106). **Today:**

- The pin covers the connector's folder, not the interpreter a script names (`#!/usr/bin/env node` takes the first
  `node` on that `PATH`) nor the CLI it calls; folders your own user can write, such as `~/.local/bin`, stay on the
  `PATH`, since most CLIs live there.
- The fakes stand in only for the programs named in `cli`, found by name on the `PATH`: `describe` runs with the real
  `PATH`, and a program not named, one run by an absolute path, or the network reached from the connector's own code
  is not held back by the kit.

## The git host as a connector

The package bundles two connectors, `github` and `gitlab`: the factory's own git host adapters, built into
`plugins/<name>/lib/` from the compiled package, so the pinned folder holds every module it runs. Each declares
`forge.read` and `forge.write` and runs `gh` or `glab` from its `PATH` with that CLI's own login; the project comes in
each request, so it needs no setting and no token. A project opts in with its project file:

```json
{ "connectors": { "forge.read": "github", "forge.write": "github" } }
```

Run `agent-factory plugin add github` once. The bundled connectors start with `#!/usr/bin/env node`, so `node` must be in
a `PATH` folder only its owner can write; where it is not (some CI tool caches), `describe` exits 127, and a link to
`node` in such a folder, put first on the `PATH`, fixes it. Then `dispatch <project>` makes every git host call of its pass through the
connector, and reads each answer back in the seam's own shapes, so a connector that answers anything else fails that
call. A git host call has the built-in adapter's room: an answer of up to 64 MiB, and time to wait out a rate limit on every
try. `FACTORY_DRY_RUN` still holds every write back, opening a change too. Without the mapping, the built-in adapter
runs.

The connector's name must be the git host's (`FACTORY_FORGE`), and each request names its git host, which the
connector checks. A setting the connector cannot honour stops the pass instead of being dropped without a word: `FACTORY_GH`,
`FACTORY_GLAB`, `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GH_HOST`, `GITLAB_TOKEN`, `GITLAB_HOST`, and a
`FACTORY_FORGE_HOST` other than github.com or gitlab.com. **Today:**

- `review`, `poll` and the coordinator's note commands (`status`, `ask`, `grill`) still use the built-in adapter; the
  others, `dispatch`, `board`, `handoff`, `waiting`, `onboard` and `request` among them, go through the connector.
- `FACTORY_IDENTITY=app` with a git host connector is refused: the App's token would have to reach the connector, and
  none may hold one (ADR-0014 P11). App projects keep the built-in adapter.
- A project on GitHub Enterprise or a self-managed GitLab keeps the built-in adapter, since the connector gets no host
  setting; so does one whose `gh` or `glab` login comes from a token in the environment.
- The connector tries a rate-limited request 4 times; `FACTORY_MAX_TRIES` does not reach it.

## Pings

The orchestrator pings you on Discord when a ticket enters your turn (#119), through the bundled `discord` notify
connector: it enters **needs you** (a hand-over, a question that waits on your answer, a manual CI job, CI skipped, a
person's push, a `/stop`, a spec changed after its approval, a START or approval it waits for, a design note) or
**ready to merge** (the gate is green), as `board` groups it. Each goes once; it goes again only after the ticket went
back to the factory and came back to you ([Pings](orchestrator.md#the-decision-table-and-the-loop)). A build held by
its blockers and the project at a cap also ping, once each time what they say changes. To set it up:
1. In the Discord channel, Integrations → Webhooks → New Webhook, and copy its URL.
2. `agent-factory setup discord` and paste it at the hidden prompt. It is kept like the claude token: the login
   Keychain on macOS, `~/.factory/secrets/discord-token` (mode 600) on Linux, never printed. On the VM run it as the
   user that runs the orchestrator.
3. `agent-factory plugin add discord`, and map `"notify": "discord"` in the project file's `connectors`.

The core hands the webhook to the connector inside the request on stdin, never in env or argv; the connector's `curl` reads
it from a 0600 config file it removes after, and the message from stdin. The text is a posting template, and every
mention is switched off, so nothing pings `@everyone`. A ping only informs: one that fails never stops the pass or
the ticket (the pass prints why, the git host note is the record) and is not tried again, and a reply in Discord is
never an approval. `FACTORY_DRY_RUN=1` prints each ping instead. The coordinator's `request notify` goes through the
same connector, within its policy and cap ([Writes](#writes)). The webhook goes only to the package's own
`plugins/discord/plugin`, matched by its real path, never to another connector that calls itself `discord`. **Today:**

- The connector runs `curl` with no proxy setting, so a host that reaches Discord only through a proxy sends no ping.
- The text is the git host's posting template, so `&` and `<` show as `&amp;` and `&lt;` in Discord.

## Writes

The coordinator holds no login, so it never writes to a tracker or a chat itself. It asks, and code performs the write
(ADR-0014 P5, P6; `src/core/plugin/request.ts`):

1. It writes a draft, as JSON, among the spec drafts in `$FACTORY_HOME/specs/` (`request` reads a draft from nowhere
   else): `{"project": "ledger", "ticket": "PROJ-1", "text": "…"}`, with `"items": ["…"]` for a list (not for
   `notify`), and a `"title"` for `tracker.create`. A draft with any other field is refused.
2. It runs `agent-factory request <tracker.comment|tracker.create|notify> --file <draft.json>`. The core checks the
   draft, cleans every text field with the posting template (`[coordinator] …`, so no line starts a quick action, a
   mention, a reference or a link), and applies the policy.
3. `allow`: the write goes out at once through the connector the project file maps it to (exit 0). `confirm`: it is kept
   in `$FACTORY_HOME/pending/`, nothing goes out, and `request` prints a command (exit 3):
   `agent-factory confirm <project>/<ticket>/<capability>/<id> '<the text>'`. The coordinator runs it, and the harness
   prompt shows you where the write goes and its exact text; your yes sends it. Say yes only when the prompt spells
   the text out in single quotes: a `confirm` whose text comes from `$(…)`, a backtick or a variable would match
   and go out, while the prompt showed you only the command that makes the text. `deny`: refused (exit 1).

A write goes out only when all of these hold, at `request` and again at `confirm`:

- the ticket's approval is current (`agent-factory approval` says `approved`); a ticket with none gets no write;
- the project file maps the capability to a connector, and that connector declared the write in its `describe`;
- the cap has room: it counts the writes since the ticket's latest approval, so approving again starts afresh. A write
  the connector failed still counts, since it may have gone out;
- at `confirm`, the text you were shown is the kept text, byte for byte, leaving out the invisible word joiners the
  cleaning puts after `@`, `#` and `!` (no one can see them to check them), and the kept request is unchanged.

Each write is logged in `$FACTORY_HOME/writes/<project>/<ticket>.jsonl` before it is sent, then its outcome; one
ticket's writes run one at a time behind `<ticket>.lock`, which holds its process ID, so a lock left by a process
that was killed is taken over. Cleaning drops every control and invisible format character (bidi controls and
isolates, tag characters, the soft hyphen, variation selectors), so what the prompt shows is what is sent. A connector answers a write with `{"kind": "done", "url": "…"}`; any other kind is a
failure. `forge.write` is the orchestrator's, but for `spec.body` below, and no Jira status, assignee or field change
has a capability.

### A spec change in the issue store

With `"specStore": "issue"` the spec is the issue's body, and the coordinator changes it through a kept write, so you
never paste a spec by hand (#542; `src/core/plugin/spec-body.ts`):

1. It reads the body with `agent-factory spec <project> <issue> --show`, writes it to
   `$FACTORY_HOME/specs/<project>/<issue>/spec.md`, and edits it there.
2. It runs `agent-factory request spec.body --file $FACTORY_HOME/specs/<project>/<issue>/spec.md`. Nothing goes out:
   the request is kept (exit 3), since `spec.body`'s policy is `confirm` or `deny`, never `allow`
   ([settings](settings.md)). It prints `agent-factory confirm <project>/<issue>/spec.body/<id> '<the whole new body>'`.
3. The coordinator runs that; the harness prompt shows you the whole new body, and your yes sets the issue's body to
   it, byte for byte, through the project's git host connector.

It is refused, and nothing is sent, unless the project keeps its specs in the issue store, the ticket is the issue
number, the file is that `spec.md`, the cap has room, and the body may be posted: every character shows (a `\r\n` line
end is the one carriage return allowed), it holds at most 65,536 characters, and no line outside code starts with `/`
(GitLab may run it as a quick action) or mentions an `@name` (the git host would notify them); put those in backticks.
Nothing in it, code included, may look like a secret (a token, a key, a login in a URL, `NAME=value` where the name
says token, secret, password or key): your yes posts the text as it is, so it is refused, never scrubbed (P4). Prose
and placeholders pass: a plain word after `token:` or `password:` (`the token: is read from the env`), a count
(`max_tokens: 4096`), and `…`, `<token>`, `${NAME}`, `$NAME`, `xxx` or `***` as the value. After `Bearer`, a word of
at most 7 letters, with or without one full stop (`a Bearer token.`), and a placeholder other than a count pass,
except after an `Authorization:` or `Authorization=` header.
It needs no approval, since a spec mostly changes before one: the cap counts the changes since the latest approval, or
since none. At `confirm` the text must be the kept text, and the issue's body must still be the one `request` saw, so
a person's edit in between is never written over. A change to an approved ticket's spec makes its approval stale, and
`confirm` says so.

**Today:**

- The pending requests and the write log belong to your own user, so the coordinator's settings deny editing them,
  but a command its Bash rules do not name could still change them; they move to the `factory` OS user with the
  approvals (ADR-0012 S2).
- No tracker connector is bundled yet, so a `tracker.comment` or `tracker.create` write needs a connector you add
  yourself; `notify` can use the bundled `discord` ([Pings](#pings)).
- Kept requests never expire; one made under an earlier approval is refused at `confirm`, but its file stays in
  `pending/` until you remove it.

## Decided, not built

For [ADR-0014](../adr/0014-plugin-model.md):

- **The front door is not a connector.** How work arrives (`agent-factory start`, a Discord command, a spec PR) is
  not a `describe` and `call` connector; ADR-0014 is scoped to say so (P1).
- **The MCP bridge is pinned and sandboxed.** When the `mcp-bridge` connector is built, the MCP servers it runs are
  pinned by version and hash and run sandboxed, like every other connector (P4). **Today:** there is no bridge.

