# skymote

A tiny agent harness in the sky, with hands on your own machines.

One loop ([Pi Durable](https://github.com/earendil-works/pi)), one tool (JavaScript in QuickJS), any sandbox. It runs on
Cloudflare Durable Objects and reaches your machines through Cloudflare Tunnel.

Status: stage 2. Commands run in virtual machines on Hawk, without a network. They can
download public npm packages and GitHub repositories through a [read-only gateway](docs/downloads.md). See [the design](docs/design.md) and the
results of [stage 0](docs/stage-0.md), [stage 1](docs/stage-1.md) and [stage 2](docs/stage-2.md).

## Use

```bash
nix run github:dravengarden/skymote#skymote -- help     # or npm install --ignore-scripts, and packages/skymote/bin/skymote.ts

skymote ask "What can you do?"          # a new session; -s <id> continues one, -v shows the scripts
skymote list                            # also: show, wait, stop, pin, unpin, rm
skymote status                          # who this machine is, and the money spent on the model
```

### For programs and agents

Every command takes `--json`. Then stdout has exactly one JSON value, also after a failure:
`{"error":{"code":"confirmation_needed","message":"…","hint":"…"}}`. Progress goes to stderr. `skymote help --json` lists all commands and options.

| Exit code | Meaning |
|---|---|
| 0 | Done |
| 1 | Failed; see `error.code` |
| 2 | Wrong use. Nothing was sent |
| 3 | A confirmation is needed, and nothing was changed |
| 4 | This machine has no access |
| 5 | `--timeout` is over, but the session goes on. Continue with `skymote wait <id>` |

It never waits for an answer from a keyboard with `--json` or without a terminal. Unknown words are errors and do not become a prompt.

### Machines

Each machine has its own token, which ends after `tokenDays` and can be revoked. To add one takes the login of Wrangler, so a token cannot
create another. The token is never shown unless `--print` says so.

```bash
skymote machines add hawk --save -C my-skymote --url https://<address>      # this machine
skymote machines add falcon --print -C my-skymote | ssh falcon skymote login --url https://<address>
skymote machines                                                            # who has access, and when it was last used
skymote machines revoke falcon
```

A revoked machine can do nothing more from its next message on, and after at most a minute nothing is sent to it. The command keeps address and
token in `~/.config/skymote/`, or takes them from `SKYMOTE_URL` and `SKYMOTE_TOKEN`.

Any client of the [Agent Client Protocol](https://agentclientprotocol.com) v2 that supports WebSocket works, too, at
`wss://<address>/acp` with such a token. With `acp-cli`: `acp-cli servers add skymote wss://<address>/acp`.

### Hosts

A host is a service with users of its own, such as Matrix, that lets them use Skymote and decides how much each may spend. List its
public key under `access.hosts`. It then signs a JWT (Ed25519, `alg` `EdDSA`) for each of its sessions:

| Claim | Meaning |
|---|---|
| `iss`, `aud` | Name of the host, and the origin of this Skymote |
| `sub` | One of the host's `users` |
| `sid` | The host's session, 1 to 64 letters, digits, `_` or `-`. The token reaches the conversations of this one only |
| `rev` | A number from 1, higher whenever `spend` changes. A lower one than before changes nothing |
| `spend` | What this `sid` may cost in total since it began, in millionths of a dollar |
| `iat`, `exp` | At most 15 minutes apart |

- `wss://<address>/acp` works as for a machine, until `exp`. The request `_skymote/authorize` with a newer `token` for the same `sid` extends it. A
  running agent goes on without any connection.
- `POST /host/session` applies the token and returns `{ rev, spend, used, reserved }`. `DELETE` also deletes the conversations of the `sid`. What
  they have cost stays recorded, and can still rise a little while the last request ends.
- `reserved` belongs to requests that run, or whose cost never became known. It counts like `used`. Before each request the highest possible cost is
  reserved, about $0.04 at $1.20 per million output tokens. **With less than that left in `spend`, every prompt is refused.**
- `usage_update` has the cost of the conversation, and the figures of the `sid` in `_meta["skymote/spending"]`. Several conversations can tell them in any
  order: the highest `rev`, and in it the highest `used`, is the newest. If money is missing, `_meta["skymote/budget"]`
  is `{ "scope": "session" }`, or `"deployment"` if the host cannot help.
- Updates carry `_meta["skymote/entry"]`. After an interruption, `session/resume` with `replayFrom: { "type": "_skymote/after", "entry": <last> }` tells
  what came later. It begins at the prompt before that entry, so some updates come again, with the same ids.

### Read-only tools from a host

A deployment can let a host offer functions to scripts. Add this top-level setting to `skymote.jsonc` for a host already in
`access.hosts`. Any change needs `--allow-access-change`.

```json
"hostTools": { "books": { "from": ["build-host"], "about": "Find books and loans." } }
```

Only these hosts see `session.mcp.acp`. In `session/new` or `session/resume` they may give
`mcpServers: [{ "type": "acp", "name": "books", "serverId": "library" }]` and must answer requests on the same socket
while opening the session. Each tool needs `annotations.readOnlyHint: true`. Only allow a host you trust to honor that
promise and to receive script arguments. For a tool named `find`, a script calls `tools.books__find({...})`.
To continue without the tools, resume with no servers. Machine tokens cannot supply tools.

## Develop

Run everything in `nix develop`. `npm run check` runs the type check, the unit tests, and the real Workers locally with a
scripted model, including crashes.

## Deploy

A directory describes a deployment, and one command makes it true:

```
my-skymote/
├── skymote.jsonc             # settings
├── instructions.md           # optional, for the agent
└── skills/<name>/SKILL.md    # optional, with other files beside it
```

```jsonc
{
  "name": "skymote",                        // of the Worker; the script Worker and the bucket are named after it
  "cloudflare": { "profile": "me" },        // optional: the profile of Wrangler
  "model": { "id": "@cf/...", "price": { "input": 0.3, "cached": 0.006, "output": 1.2 } },   // dollars per million tokens
  "budgets": [{ "window": "30d", "usd": 10 }],
  "sandbox": { "vpcService": "...", "audience": "..." },   // optional: a runner behind Cloudflare Tunnel. Without it files are only in memory; `false`: no sandboxes
  "sessions": { "keepDays": 30 },           // optional: a session is deleted so many days after its last use, unless it is pinned
  "access": { "users": [{ "name": "me" }], "tokenDays": 90,   // exactly one user for now
    "hosts": [{ "name": "matrix", "keys": ["<Ed25519 public key, base64url>"], "users": ["me"] }] }   // optional; two keys at most, to change them
}
```

```bash
skymote apply my-skymote             # shows the changes and asks
skymote apply my-skymote --dry-run   # only shows them, and names them as a plan
skymote apply my-skymote --plan <id> # deploys exactly that plan, or nothing
```

- `--plan` is for agents: show the changes to the owner, and deploy what they have seen. It is refused if the directory, Skymote or the live
  Worker has changed since. Changes of who has access need `--allow-access-change` in any case.
- A new deployment lets nobody in until a machine is added.
- Skills go to `releases/<release>/` in the bucket, and the Worker is switched last. If anything fails before that, the
  old release goes on; run it again. Old releases stay.
- A shorter `keepDays` counts for a session from its next prompt. One that is not used again can stay as long as was set before, so delete
  it if it has to go. Cloudflare can restore deleted data for 30 days, for whoever may deploy the Worker.
- `"sandbox": false` does not remove sandboxes that exist. Their machine does, after 24 hours without use.
- To go back, apply the older directory. Never deploy `packages/*/wrangler.jsonc` directly: they are incomplete.
- A new version of the script Worker gets a new name, and the one it replaces is deleted; it stores nothing. Deploy when no session is
  busy: scripts can fail during the switch, and for some minutes in sessions that are awake.
