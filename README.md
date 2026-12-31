# Skymote

**A freehand agent in the sky, inside walls you set.** · [Website](https://dravengarden.github.io/skymote/) · [中文](https://dravengarden.github.io/skymote/zh/)

Skymote gives the model one tool and leaves the rest to it: no fixed workflow, and no question before each step. This is the idea of Microsoft's
[Freehand](https://github.com/microsoft/FreeHand), in another place. Freehand runs on your computer with your permissions. Skymote runs in your own
Cloudflare account, keeps working when your laptop is closed, and does its work in sandboxes. They share no code; see
[how they differ](docs/architecture.md#skymote-and-freehand).

The sandboxes can be in different places:

| Where | Sandbox | |
|---|---|---|
| Cloudflare | Linux containers in your own account | Works today |
| Your servers | Linux virtual machines, over a tunnel that needs no open port | Works today |
| Hosted services | Such as E2B | Planned |
| Your Mac | macOS and Xcode | Planned |

Here it uses three sandboxes on one server:

```console
$ skymote ask 'Clone sindresorhus/is, slugify and p-map from GitHub, each in a sandbox of its own,
  in parallel. Tell me for each: tracked files, version, last commit date.'

All three cloned in parallel, each in its own sandbox:

| Repo                  | Tracked files | Version | Last commit date |
|-----------------------|---------------|---------|------------------|
| sindresorhus/is       | 19            | 8.1.0   | 2026-12-24       |
| sindresorhus/slugify  | 13            | 4.0.1   | 2026-11-09       |
| sindresorhus/p-map    | 17            | 7.1.2   | 2026-12-05       |
```

This is a real run, slightly shortened. It took 13.5 seconds, and the model cost $0.0012.

## How it works

The model has a single tool: it writes JavaScript. Everything else is a function that the script calls, so one step can start three machines,
run a command in each, and return only what matters.

```js
const names = ["is", "slugify", "p-map"];
await Promise.all(names.map((id) => tools.sandbox_create({ id })));
return await Promise.all(names.map((id) =>
  tools.sandbox_exec({ id, command: `git clone --quiet https://github.com/sindresorhus/${id} repo && …` })));
```

```text
 Cloudflare     you ──▶ session ──▶ script ──▶ quota and record
                        keeps the   QuickJS: no network,    │
                        conversation files or secrets       │
 ───────────────────────────────────────────────────────────┼── tunnel, opened from your side
 your machine                      virtual machines ◀── runner
                                   one per sandbox      checks a signed token
```

- **It survives interruptions.** A command keeps running while the session restarts or a new release goes out, and it is never started twice.
- **It treats its own commands as hostile.** Each sandbox is a virtual machine of its own without a way to the network. You can allow
  read-only downloads from npm and GitHub.
- **It keeps to a budget.** You set limits such as $5 a week for the model. The highest expected cost of each request is reserved before it is
  sent. This is an estimate from list prices, so the bill can differ a little.
- **It sleeps when idle.** Beyond the $5 Workers Paid plan, the model and containers, normal use is expected to cost nothing extra.

The loop is [Pi Durable](https://github.com/earendil-works/pi), on Cloudflare Durable Objects. All parts are described in the
[architecture](docs/architecture.md).

## Get started

You need [Nix](https://nixos.org/download/) or [Node 24](docs/deploy.md#the-command), a Cloudflare account with the Workers Paid plan, and a login with `wrangler login`.

1. Describe your deployment in `my-skymote/skymote.jsonc`:

   ```jsonc
   {
     "name": "skymote",
     "model": {
       "id": "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
       "price": { "input": 0.3, "cached": 0.006, "output": 1.2 }   // dollars per million tokens; check the current price
     },
     "budgets": [{ "window": "7d", "usd": 5 }],
     "sandboxes": { "cloud": { "container": "standard-1", "downloads": true } },   // Cloudflare bills these apart from the budget
     "access": { "users": [{ "name": "me" }] }
   }
   ```

2. Deploy it. The command shows every change and asks first.

   ```bash
   alias skymote='nix run github:dravengarden/skymote#skymote --'
   skymote apply my-skymote
   ```

3. Give this computer its own token, and ask something:

   ```bash
   skymote machines add laptop --save -C my-skymote --url https://<address of the Worker>
   skymote ask "What can you do?"
   skymote                                         # or talk to it in this terminal
   ```

4. Its commands run in [Cloudflare Containers](docs/containers.md). To use your own hardware, too, [connect a machine](docs/runner.md). This takes
   an x86-64 NixOS machine with KVM.

### On your other computers

Only the deployment needs Nix or Node. To use Skymote from a Mac with Apple silicon or any Linux, install the command by itself:

```bash
curl -fsSL https://dravengarden.github.io/skymote/install.sh | sh
```

Then [give that computer a token](docs/command.md#machines).

## Use it from anywhere

| From | How |
|---|---|
| A terminal | `skymote` opens a conversation, `skymote ask` gives one answer. See [the command](docs/command.md) |
| Scripts and other agents | `--json` on every command, with fixed exit codes and no questions |
| Another client | [Agent Client Protocol](https://agentclientprotocol.com) v2 at `wss://<address>/acp` |
| A service with its own users | Signed tokens with a spending limit for each session. See [hosts](docs/hosts.md) |

## Limits today

- One user per deployment. Several machines and services can act for that user.
- Models from Workers AI only.
- A server of yours has to run NixOS on x86-64.
- The budgets cover the model, not the containers.
- The sandboxes are built for your own agent, which may have been misled. They are not for renting out to strangers.
- There is no web interface.

## Documentation

| | |
|---|---|
| [Architecture](docs/architecture.md) | The parts, the way of a prompt and a command, where data is, who trusts whom |
| [Deploy](docs/deploy.md) | All settings, plans for agents, going back |
| [Cloudflare Containers](docs/containers.md) | Sizes, cost, what is kept and what can be lost |
| [Connect a machine](docs/runner.md) | Tunnel, NixOS module, limits |
| [The command](docs/command.md) | JSON output, exit codes, machines and tokens |
| [Hosts](docs/hosts.md) | Let a service offer Skymote to its users |
| [Downloads](docs/downloads.md) | What the npm and GitHub gateway allows, and what remains risky |
| [Design](docs/design.md) | Why it is built like this, quotas, threat model |
| Test results | [Stage 0](docs/stage-0.md), [stage 1](docs/stage-1.md), [stage 2](docs/stage-2.md) |

## Develop

```bash
nix develop
npm install --ignore-scripts
npm run check                                   # types, unit tests, and the real Workers locally with a scripted model
nix build .#checks.x86_64-linux.machine         # the runner in a virtual machine, attacked from inside
```

The website is in [`site/`](site/): plain files, without a build, in English and Chinese. A push to `main` publishes it.

## License

[Apache 2.0](LICENSE). The fonts in `site/fonts/` are under the SIL Open Font License.
