# Custom agents

**A proposal. Only step 1 is built: sandboxes are a part, see `packages/skymote/src/part.ts`. You cannot use `agent.ts` yet.** It was reviewed by Astra 6.3 Max in January 2027, by reading the code; the findings that
hold are worked in. The behaviour after a restart still has to be proved by tests.

Skymote works without any code, and everything about the agent can be changed in code. These are one product: the defaults are written with
the same interface that you use.

## What you write

`skymote.jsonc` says where the agent runs and what it is connected to. An optional `agent.ts` beside it says what the agent is. Without that
file you get today's agent.

```ts
import { defineAgent, functions, fn } from "skymote";
import { sandbox } from "skymote/sandbox";

const shop = functions("shop", "Orders and stock.", {
  orders: fn({
    description: "Orders of one day.",
    input: { type: "object", properties: { day: { type: "string" } }, required: ["day"] },
    replay: "safe",
    run: async ({ day }, { env }) => (await env.DB.prepare("SELECT * FROM orders WHERE day = ?").bind(day).all()).results,
  }),
});

export default defineAgent({
  prompt: "You look after my shop.",
  parts: [shop, sandbox()],
});
```

A script calls `tools.shop__orders({ day })`. Without `sandbox()` in the list, the agent has no sandboxes.

| Field | Default | |
|---|---|---|
| `parts` | `[sandbox()]` if `skymote.jsonc` has `sandboxes`, otherwise none | What the agent can do |
| `prompt` | The built-in role | Replaces the role. The rules for writing scripts stay, as a section of their own |
| `model` | `model` in `skymote.jsonc` | A provider of Pi, the model and its price, always together |
| `limits` | Today's values | Time and output of a script, turns of a run |

Skills stay in `skills/` and need no field.

## A part

There is one concept. A part is a Pi extension, or a function that makes one for a session:

```ts
type Part = PartExtension | ((session: PartSession) => PartExtension);
type PartSession = { env; user; store; loadSkill };     // made once per session object
type PartExtension = Extension & { onRun?(); onIdle?(); onDelete?() };
```

- `functions()` and `fn()` are helpers that produce such an extension. Any Pi extension works as it is.
- Pi already has prompt sections and a hook for the end of a script, so there are none of our own.
- `onRun` is called when a run begins, and when one goes on after a restart. `onIdle` is called when it has ended, also after an error.
- `onDelete` must be repeatable, and work in an object that has just started. If it throws, the session's data stays and the deletion is
  tried again, at the latest after a day. A part that can afford to leave something behind catches its own errors, as `sandbox()` does, because machines clean up by
  themselves.
- The alarm and the deletion of the database stay with the session.

**Our own sandboxes are built this way.** If that is not possible, the interface is not good enough. The function of the part is made once, so
that all calls share one `Sandboxes` with its queue and its transactions.

## Functions

- **They run in the Worker, not in QuickJS.** They have the network, bindings and secrets. The script only gets what they return.
- **They are trusted code.** A misled model can call every function it is given, with any arguments, so a function should be able to do only
  what the agent may do.
- **They return JSON.** `fn` declares an output schema, by default one that accepts any JSON. Without a schema Pi gives the script only text.
- **An interrupted call is not repeated by default.** It may have happened or not, so it throws, and a script that wants to go on has to catch it:

  ```js
  try { await tools.shop__refund({ order }) } catch (e) { return "Unknown whether the refund went out: " + e.message }
  ```

- **With `replay: "safe"` it runs again**, but only in the same release. If the code has changed meanwhile, it counts as interrupted, because new
  code would get old arguments.
- **Every call has an `id`** such as `op-7m3kq9x2td`: short, without letters that look alike, so that a model can copy it. It stays the same when
  the call is repeated. `run` can give it to another service as an idempotency key, and the error of an interrupted call names it, so the
  agent can ask that service what became of the call. Pi's own task ids begin at 2 in every session, so they are not unique outside of it.
- `fn` keeps the id and the release in Pi's `memo` before it starts. If they are there already, the call was interrupted.
- **Every call has a deadline**, enforced with `withDeadline()`. Pi only passes the signal on.
- **Long computing blocks the session.** Put it into another Worker and bind that.
- **Names are checked when the session starts,** over all parts together. Two names that become the same in JavaScript, such as `a-b` and `a_b`,
  would stop every script.

If only the script Worker fails, the whole script ends with an error, as today.

## What a Pi extension can break

An extension can change any request and any tool. That is the freedom it is for, and it is your code. We only prevent accidents: the names
`skymote` and `codemode` are taken, and our limits for scripts are applied last. An extension that raises the output limit of a model request
makes the reservation too low; the budget still counts what the request really cost.

## Model and budget

- The price belongs to the model. It gets an optional `cacheWrite`, which is charged like input today and costs more with some providers.
- All requests go through the meter, also compaction. `models: false` stays.
- There is no switch to turn budgets off. Set a high one. A price of 0 becomes valid, for a model that costs nothing per token.
- An existing session takes over a new model, prompt and limits before its next run. Instructions given by the client stay.

## Deploying

- `agent.ts`, `package.json`, a lockfile, `node_modules`, `tsconfig.json` and other source files become part of the directory.
- `skymote` and `skymote/sandbox` are aliases for modules without the entry of the Worker. npm packages come from your `node_modules`.
- **What was shown is what is deployed.** Today `apply` builds once to compare and again to deploy. It will build once, keep the result, and
  deploy that with `--no-bundle`. The digest must not depend on where the directories are.
- `bindings` in `skymote.jsonc` begins with D1, KV, R2 and other Workers. Each kind is compared with what is deployed, in both directions.
- `secrets` is a list of names. `apply` says which have no value yet, and never shows a value. Names that Skymote uses are refused.
- **Leaving out `sandboxes` will mean none.** Today it means files in memory, which is useful only in tests. `apply` shows it as a change, and the
  release notes say so.
- The prompt describes the functions that are installed, not what the settings say.

## Later

- Tools that the model sees next to `codemode`. They need a life cycle of their own, because everything today assumes that a script calls.

## Steps

1. Move the sandboxes behind the interface, without changing what the agent does. The present tests must pass.
2. Load `agent.ts`, with functions and a prompt, and build only once. Tests interrupt a function that writes, one that is safe, and one whose code has
   changed. Deploy an example without any sandbox.
3. Bindings, secrets, and other models with their prices.
4. Describe it in the README and on the website as available.

## Fixed

Pi as the loop, Cloudflare as the place, and the name `codemode`, which Pi does not let us change. What the runner on your machine allows is
set on that machine, never by the agent.
