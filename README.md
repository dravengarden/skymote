# Skymote

**A general agent in your own cloud.** · [Website](https://dravengarden.github.io/skymote/) · [中文](https://dravengarden.github.io/skymote/zh/)

Give Skymote a task in plain words and close your laptop. It works on it in your own Cloudflare account, and has the answer ready when you come
back: a calculation, a comparison, a cleaned-up table, or a look into some software.

Skymote is the [Pi](https://github.com/earendil-works/pi) agent, running on Cloudflare. It works without writing any code, and
[you can change what it is](#make-it-yours).

Sandboxes are optional. With them it also has computers to work on, and they can be in different places:

| Where | Sandbox | |
|---|---|---|
| Cloudflare | Linux containers in your own account | Works today |
| Your servers | Linux virtual machines, over a tunnel that needs no open port | Works today |
| Hosted services | Such as E2B | Planned |
| Your Mac | macOS and Xcode | Planned |

Here it uses three sandboxes on one server:

```console
$ skymote ask 'I save $500 a month for 20 years. Compare three plans by simulating 10,000 futures for each:
  calm (3% a year, deviation 4%), balanced (5%, deviation 10%) and bold (7%, deviation 16%). …'

| Plan     | Typical result | Bad case (worst tenth) | Less than paid in |
|----------|---------------:|-----------------------:|------------------:|
| Calm     |       $162,916 |               $142,078 |             0.24% |
| Balanced |       $195,904 |               $138,032 |             3.60% |
| Bold     |       $229,058 |               $130,292 |             6.80% |
```

This is a real run, shortened. It took 40 seconds, and the model cost $0.006. The returns are assumptions of the question, so this is arithmetic and
not financial advice.

## How it works

Inside, it is a [CodeAct](https://arxiv.org/abs/2402.01030) agent: the model has a single tool, which runs JavaScript, and everything else is a function in it.
One step of the model is one script. It can start three machines, run a command in each, and return only what matters. The model does not read
the results in between. [More about this](docs/architecture.md#why-code).

```js
const ids = ["calm", "balanced", "bold"];
await Promise.all(ids.map((id) => tools.sandbox_create({ id })));
await Promise.all(ids.map((id) => tools.sandbox_write({ id, path: "sim.py", content: script })));
return await Promise.all(ids.map((id) => tools.sandbox_exec({ id, command: `python3 sim.py ${params[id].join(" ")}` })));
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

The loop, the scripts and their recovery come from [Pi Durable](https://github.com/earendil-works/pi), on Cloudflare Durable Objects. Skymote adds the
sandboxes, the budget, access and the deployment. All parts are described in the
[architecture](docs/architecture.md).

## Make it yours

Everything here is optional. Leave it out, and you get the defaults.

| | Today |
|---|---|
| Instructions | `instructions.md`, added to the built-in prompt |
| Skills | `skills/<name>/SKILL.md`, for the things you want done your way |
| Model | Any model on Workers AI that can call tools, or [another provider](docs/deploy.md#another-provider) |
| Sandboxes | On Cloudflare, on your servers, both, or none at all |
| Your own agent | `agent.ts`: functions of your own for its scripts, another role, other limits |

```ts
// my-skymote/agent.ts
import { defineAgent, fn, functions } from "skymote";

const dice = functions("dice", "Roll dice.", {
  roll: fn({ description: "One die, 1 to 6.", run: () => 1 + Math.floor(Math.random() * 6) }),
});

export default defineAgent({ prompt: "You are the referee of a board game.", parts: [dice] });   // add sandbox() to keep the sandboxes
```

[Your own agent](docs/custom-agents.md) has the details, and [`examples/weather`](examples/weather/agent.ts) only looks up the weather, and
[`examples/notes`](examples/notes/agent.ts) remembers things in a database.

Without sandboxes the agent still runs scripts, so it can calculate and work on text you give it. It has no shell and no files then.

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
     "sandboxes": { "cloud": { "container": "standard-1", "downloads": true } },   // optional. Cloudflare bills these apart from the budget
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

4. With the `sandboxes` above, its commands run in [Cloudflare Containers](docs/containers.md). To use your own hardware, too, [connect a machine](docs/runner.md). This takes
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

- It does not browse the web, and this is not planned. A sandbox reaches public npm packages and GitHub repositories at most.
- One user per deployment. Several machines and services can act for that user.
- Models outside Workers AI are new, and not yet tested with a real provider.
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
| [Your own agent](docs/custom-agents.md) | `agent.ts`: functions, role, limits, parts |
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
