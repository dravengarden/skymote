# Deploy

## The command

`apply` and `machines add` build and deploy the Workers from their source, with the login of Wrangler. There are two ways to run them:

```bash
nix run github:dravengarden/skymote#skymote -- apply my-skymote

# or with Node 24
git clone https://github.com/dravengarden/skymote && cd skymote && npm ci --ignore-scripts
node packages/skymote/bin/skymote.ts apply ../my-skymote
```

The [downloaded program](command.md#install) is for everything else. It has no source, so it cannot deploy.

## The directory

A directory describes a deployment, and one command makes it true:

```
my-skymote/
├── skymote.jsonc             # settings
├── instructions.md           # optional, for the agent
├── agent.ts                  # optional, your own agent, with what it imports beside it
└── skills/<name>/SKILL.md    # optional, with other files beside it
```

```jsonc
{
  "name": "skymote",                        // of the Worker; the script Worker and the bucket are named after it
  "cloudflare": { "profile": "me" },        // optional: the profile of Wrangler
  "model": { "id": "@cf/...", "price": { "input": 0.3, "cached": 0.006, "output": 1.2 } },   // dollars per million tokens
  "budgets": [{ "window": "30d", "usd": 10 }],
  "sandboxes": {                            // optional. Without it, or with `false`, there are none
    "cloud": { "container": "standard-1", "downloads": true },          // Cloudflare Containers. The first place is the default
    "my-machine": { "vpcService": "...", "audience": "...", "max": 5 }  // a runner behind Cloudflare Tunnel
  },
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
- `sandboxes` can have up to 8 places. See [containers](containers.md) and [your own machine](runner.md) for their settings. Every place can have
  `max`, for each session, and `about`, which the model reads.
- `"sandboxes": false`, or taking a place away, does not remove sandboxes that exist. They end by themselves after 24 hours without use.
- Until January 2027 a deployment without `sandboxes` had one that kept files in memory. Now it has none, and `apply` shows that as a change.
- Until December 2026 there was one place, called `sandbox`. To keep its sandboxes, call it `hawk`: that was its fixed name.
- To go back, apply the older directory. Never deploy `packages/*/wrangler.jsonc` directly: they are incomplete.
- A new version of the script Worker gets a new name, and the one it replaces is deleted; it stores nothing. Deploy when no session is
  busy: scripts can fail during the switch, and for some minutes in sessions that are awake.
