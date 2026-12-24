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

```bash
npx wrangler deploy -c packages/script-worker/wrangler.jsonc --profile draven   # first, the other one binds to it
npx wrangler deploy -c packages/skymote/wrangler.jsonc --profile draven
```

What may be spent on the model is set by `BUDGETS` in `packages/skymote/wrangler.jsonc`. Change `PRICE` together with `MODEL`.

A skill is a folder with a `SKILL.md` in the R2 bucket `skymote-skills`:
`npx wrangler r2 object put skymote-skills/<name>/SKILL.md --file SKILL.md --remote --profile draven`. A session reads its
skills when its object starts.
