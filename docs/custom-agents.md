# Your own agent

Skymote works without any code. To change what the agent is, put an `agent.ts` beside `skymote.jsonc`:

```ts
import { defineAgent, fn, functions } from "skymote";
import { sandbox } from "skymote/sandbox";

const shop = functions("shop", "Orders and stock.", {
  orders: fn<{ day: string }>({
    description: "Orders of one day.",
    input: { type: "object", properties: { day: { type: "string" } }, required: ["day"] },
    replay: "safe",
    run: async ({ day }, { signal }) => (await fetch(`https://shop.example/orders?day=${encodeURIComponent(day)}`, { signal })).json(),
  }),
});

export default defineAgent({
  prompt: "You look after my shop.",
  parts: [shop, sandbox()],
});
```

A script of the model calls `tools.shop__orders({ day })`. Without `sandbox()` in the list, the agent has no sandboxes.
[`examples/weather`](../examples/weather/agent.ts) and [`examples/notes`](../examples/notes/agent.ts) are whole agents without any.

| Field | If you leave it out | |
|---|---|---|
| `parts` | `[sandbox()]` | What the agent can do. `sandbox()` uses the places in `skymote.jsonc`, and does nothing if there are none |
| `prompt` | The built-in role | Replaces the role. The rules for writing scripts stay. `instructions.md` is added in any case |
| `limits` | One hour, 10,000 tokens | `scriptMs` and `scriptOutputTokens`: how long a script may take, and how much of its output the model reads |

`skymote apply` bundles the file with what it imports, also packages from the `node_modules` beside it. Types are not checked. What it has
shown is exactly what it deploys.

## Functions

- **They run in the Worker, not in QuickJS.** They have the network and everything else the Worker has. The script only gets what they return.
- **They are trusted code.** A misled model can call every function it is given, with any arguments, so a function should be able to do only
  what the agent may do.
- **They return JSON.** `output` is the JSON Schema of the result. It is optional, but with it the model knows what it gets.
- **An interrupted call is not repeated by default.** Nobody knows whether it has happened, so it throws. A script that wants to go on
  catches that:

  ```js
  try { await tools.shop__refund({ order }) } catch (e) { return "Not known whether the refund went out: " + e.message }
  ```

- **With `replay: "safe"` it runs again**, but only in the same release. If anything was deployed meanwhile, it counts as interrupted, because new
  code would get old arguments.
- **Every call has an `id`** such as `op-7m3kq9x2td`: short, without letters that look alike, so that a model can copy it. It stays the same when
  the call is repeated. `run` can give it to another service as an idempotency key, and the error of an interrupted call names it, so the
  agent can ask that service what became of the call.
- **Every call has a deadline**, two minutes or `timeoutMs`. Pass `signal` on, so that the work ends with it.
- **Long computing blocks the session.** Do it in another Worker.

If only the Worker that runs the scripts fails, the whole script ends with an error.

## Databases, other Workers and keys

`skymote.jsonc` says what the functions can use. They find it in `env`:

```jsonc
"bindings": {
  "DB": { "d1": "<id of the database>" },
  "CACHE": { "kv": "<id of the namespace>" },
  "FILES": { "r2": "<name of the bucket>" },
  "SHOP": { "worker": "<name of the Worker>", "entrypoint": "Orders" }   // `entrypoint` is optional
},
"secrets": ["SHOP_KEY"]                                                  // only names
```

```ts
run: async ({ day }, { env, signal }) => (await fetch(`https://shop.example/orders?day=${day}`, { signal, headers: { authorization: `Bearer ${env["SHOP_KEY"]}` } })).json()
```

```bash
skymote secrets set SHOP_KEY -C my-skymote < key.txt   # after the first `apply`; a later one keeps the value
skymote secrets -C my-skymote                          # which are set; never the values
```

- `apply` does not create databases, namespaces or buckets, and never deletes them. It says which secrets have no value.
- Never write a key into `agent.ts`: it would be in the program.
- A script never sees `env`. But what a function returns goes to the model, so do not return a key, nor an error that contains one.
- [`examples/notes`](../examples/notes/agent.ts) keeps notes in D1. Its `add` can be repeated, because the `id` of the call is the key of the row.

A model outside Workers AI needs no code, only [a few lines in `skymote.jsonc`](deploy.md#another-provider).

## Parts

`functions()` makes a part, and so does `sandbox()`. A part is an extension of [Pi](https://github.com/earendil-works/pi), or a function that makes
one for a session:

```ts
type Part = PartExtension | ((session: PartSession) => PartExtension);
type PartSession = { env; user; store; loadSkill };       // made once for each object of a session
type PartExtension = Extension & { onRun?(); onIdle?(); onDelete?() };
```

- `onRun` is called when a run begins, and when one goes on after a restart. `onIdle` is called when it has ended, also after an error.
- `onDelete` must be repeatable, and work in an object that has just started. If it throws, the session's data stays and the deletion is
  tried again, at the latest after a day. `sandbox()` catches its own errors, because machines clean up by themselves.
- The alarm and the deletion of the database stay with the session.
- Scripts see all functions side by side. If two have the same name, or one has a name that Skymote needs, the session does not start, and the log
  of the Worker says where. Two sets made with `functions()` under one name are already refused when you deploy.

An extension can change any request and any tool. That is what it is for, and it is your code. Our limits for scripts are applied last. One that
raises the output limit of a model request makes the reservation too low; the budget still counts what the request really cost.

Extensions of Pi are accepted by the interface, but so far only our own have been tested.

## Later

Tools that the model sees next to `codemode`. They need a life cycle of their own, because everything today assumes that a script calls.

## Fixed

Pi as the loop, Cloudflare as the place, and the name `codemode`, which Pi does not let us change. What the runner on your machine allows is
set on that machine, never by the agent.
