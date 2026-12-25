# skymote

A tiny agent harness in the sky, with hands on your own machines.

One loop ([Pi Durable](https://github.com/earendil-works/pi)), one tool (JavaScript in QuickJS), any sandbox. It runs on
Cloudflare Durable Objects and reaches your machines through Cloudflare Tunnel.

Status: stage 2. Commands run in virtual machines on Hawk, without a network. They can
download public npm packages and GitHub repositories through a [read-only gateway](docs/downloads.md). See [the design](docs/design.md) and the
results of [stage 0](docs/stage-0.md), [stage 1](docs/stage-1.md) and [stage 2](docs/stage-2.md).

## Use

```bash
npm install --ignore-scripts
packages/skymote/bin/skymote.ts "What can you do?"   # new session; -s <id> continues one, -v shows the scripts
packages/skymote/bin/skymote.ts list                 # also: show, stop, pin, unpin, rm
packages/skymote/bin/skymote.ts usage                # money spent on the model, and the budgets
```

The command reads the address and token from `~/.config/skymote/url` and `~/.config/skymote/token`.

Any client of the [Agent Client Protocol](https://agentclientprotocol.com) v2 that supports WebSocket works, too, at
`wss://<address>/acp` with the same token. With `acp-cli`: `acp-cli servers add skymote wss://<address>/acp`.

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
  "access": { "users": [{ "name": "me" }] }                 // exactly one for now
}
```

```bash
nix run github:dravengarden/skymote#skymote -- apply my-skymote --dry-run   # or packages/skymote/bin/skymote.ts
```

- It shows what differs from the live Worker and asks. `--yes` answers for everything except who has access; that needs
  `--allow-access-change`, too.
- The first time, `--secrets-file` names a JSON file with `OWNER_TOKEN`. Afterwards secrets are changed with `wrangler secret put`.
- Skills go to `releases/<release>/` in the bucket, and the Worker is switched last. If anything fails before that, the
  old release goes on; run it again. It deletes nothing.
- To go back, apply the older directory. Never deploy `packages/*/wrangler.jsonc` directly: they are incomplete.
- A new version of the script Worker gets a new name, so that running scripts can end on the old one. Still, deploy when no
  session is busy: scripts that run during the switch can fail.
