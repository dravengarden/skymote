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
  "sandbox": { "vpcService": "...", "audience": "..." },   // optional: a runner behind Cloudflare Tunnel
  "access": { "users": [{ "name": "me" }], "tokenDays": 90 }   // exactly one user for now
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
- To go back, apply the older directory. Never deploy `packages/*/wrangler.jsonc` directly: they are incomplete.
- A new version of the script Worker gets a new name, and the one it replaces is deleted; it stores nothing. Deploy when no session is
  busy: scripts can fail during the switch, and for some minutes in sessions that are awake.
