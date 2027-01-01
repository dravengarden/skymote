# Custom agents

**A proposal. Nothing on this page is built yet.**

Skymote works without any code, and everything about the agent can be changed in code. These are one product: the defaults are written with
the same interface that you use.

## What you write

`skymote.jsonc` says where the agent runs and what it is connected to. An optional `agent.ts` beside it says what the agent is. Without that
file you get today's agent.

```ts
import { defineAgent, fn } from "skymote";
import { sandbox } from "skymote/sandbox";

export default defineAgent({
  prompt: "You look after my shop.",
  functions: {
    shop: {
      about: "Orders and stock.",
      orders: fn({
        description: "Orders of one day.",
        input: { type: "object", properties: { day: { type: "string" } }, required: ["day"] },
        repeat: "safe",
        run: ({ day }, { env }) => env.DB.prepare("SELECT * FROM orders WHERE day = ?").bind(day).all(),
      }),
    },
    sandbox: sandbox(),
  },
});
```

A script calls `tools.shop__orders({ day })`. Remove the line `sandbox: sandbox()`, and the agent has no sandboxes.

| Field | Default | |
|---|---|---|
| `functions` | `sandbox()` if `skymote.jsonc` has `sandboxes` | Sets of functions for scripts |
| `prompt` | The built-in role | Replaces the role. The rules for writing scripts stay, as a section of their own |
| `model` | `model` in `skymote.jsonc` | Any provider of Pi |
| `skills` | The folder `skills/` | |
| `extensions` | None | Pi extensions, passed on unchanged |
| `direct` | None | Names of functions the model sees as tools of its own, next to `codemode` |
| `limits` | Today's values | Time and output of a script, turns of a run |

`skymote.jsonc` gets `bindings`, for D1, R2, KV and other Workers, and `secrets`, a list of names. `apply` shows both before it deploys.

## Sandboxes are not special

`sandbox()` has to be possible with the public interface. Today the session calls the sandboxes directly in several places. A set of
functions therefore gets these optional hooks, and the session loses its own knowledge of sandboxes:

| Hook | What sandboxes use it for |
|---|---|
| `section` | The types in the prompt |
| `onPrompt` | Connecting early, while the model thinks |
| `onScriptEnd` | Stopping commands that nobody waits for any more |
| `onIdle` | Closing the connection |
| `onDelete` | Destroying what the session has created |

If our own sandboxes cannot be built this way, the interface is not good enough.

## Rules

- **Functions run in the Worker, not in QuickJS.** They have the network, bindings and secrets. The script only gets what they return.
- **They are trusted code.** A function can do whatever the Worker can. A misled model can call every function it is given, with any
  arguments, so a function should be able to do only what the agent may do.
- **Interrupted calls are not repeated by default.** The script gets an error that says the outcome is unknown. With `repeat: "safe"` the
  call runs again, with the same `id`, which can serve as an idempotency key.
- **Long computing blocks the session.** Put it into another Worker and bind that.
- **Every call has a deadline** and an abort signal, as now.
- **A model without a price cannot have a budget.** `"budgets": false` has to be written out. Leaving the budget out stays an error.

## Deploying

- `apply` bundles `agent.ts` with the Worker. Its npm packages come from the `node_modules` of your directory.
- The id of a plan covers the bundle, so a change in the code or in a package makes an old plan invalid.
- Bindings and secrets cannot use the names Skymote needs.
- Leaving out `sandboxes` will mean none. Today it means files in memory, which is useful only in tests.

## Steps

1. Move the sandboxes behind the interface, without changing what the agent does. The present tests must pass.
2. Load `agent.ts`, with functions and a prompt. Deploy an example without any sandbox, and one that writes, interrupted in the middle.
3. Bindings, secrets, other models, extensions and `direct`.
4. Describe it in the README and on the website as available.

## Fixed

Pi as the loop, Cloudflare as the place, and the name `codemode`, which Pi does not let us change. What the runner on your machine allows is
set on that machine, never by the agent.
