# skymote: design and plan (v16)

> A minimal agent harness on Cloudflare. One loop, one tool, any sandbox.

Status: stages 0 and 1 are done, see the results of [stage 0](stage-0.md) and [stage 1](stage-1.md).
v16 adds the Agent Client Protocol (section 11). v14 replaces bubblewrap with a virtual machine per sandbox; v15 replaces single requests to the machine with one connection. v10 was reviewed by Astra 6.3 Max and its findings are fixed here. v11 was not reviewed: it puts our own machines
first and replaces our own hub and tunnel with Cloudflare's. v9.1 stays in `history/cloud-agent-plan-v9.1.md` as history.

This page has the reasons and the measurements. For how the parts fit together, start with the [architecture](architecture.md).

## 1. Principles

1. **One loop.** Pi Durable, through `PiHarness` from the Cloudflare Agents SDK. No agent adapters.
2. **One tool.** The model sees only `codemode`. It writes JavaScript, and everything else is a function
   that the script calls.
3. **Many sandboxes, or none.** `SandboxProvider` is the only extension point we design ourselves. The
   [proposal for custom agents](custom-agents.md) changes this: sandboxes become one set of functions among the user's own.
4. **Reuse before building.** Durability, replay, waiting for a person, transcripts, compaction and type
   declarations come from Pi. We write only what is missing.

Not in v1: other hosts, other loops, a web UI, npm packages inside scripts, approval by a
person.

Out of scope: browsing the web.

## 2. Architecture

```text
client ──▶ Worker (identity) ──▶ Session Durable Object ◀──▶ Connection Durable Object ◀── client that speaks ACP
                                   Pi loop, our system prompt, skills
                                   │ one tool: codemode
                                   ▼
                                 Script Durable Object, in a separate Worker
                                   QuickJS: no network, files or secrets
                                   │ tools.sandbox_*, tools.<yours>  
                                   ▼
                                 Session Durable Object: policy → quota → audit
                                   │ SandboxProvider
                                   ▼
                                 Workers VPC ──▶ Cloudflare Tunnel ──▶ cloudflared ──▶ runner
                                                                       └──── our machine ────┘
```

There are two kinds of sandbox. **QuickJS** runs short scripts that decide what to do. A **sandbox** is a small virtual
machine with its own disk, on one of our machines or in Cloudflare Containers (5.3), where commands run.

QuickJS runs in a separately deployed Worker because it blocks its thread while it computes. Pi measured a
script computing for 10 seconds: it delayed the session by 10 seconds in the session's own object and in a
Dynamic Worker, but by about 50 ms in a separate Worker's Durable Object.

## 3. The one tool

```js
await Promise.all(["t1", "t2"].map(id => tools.sandbox_create({ from: "workers", id })))
const results = await Promise.all(["t1", "t2"].map((id, i) =>
  tools.sandbox_exec({ id, command: `npm test -- --shard=${i + 1}/2` })))
return results.filter(r => r.exitCode !== 0)
```

- The session sets `modelTools: [codemode]`, so the model is offered nothing else. Our tools also declare
  `callers: ["tools"]`.
- Pi's `models.*` functions are off (`models: false`): they would let a script start paid model calls.
- The model's own `codemode` calls run one after another (`toolExecution: "sequential"`). `Promise.all` inside a
  script still runs in parallel.
- Pi generates TypeScript declarations from each tool's schema. The model sees them step by step (3.1).
- Only a script's output reaches the model. Values pass between scripts with `store()` and `load()`.
- After a restart, Pi replays the script and returns the recorded results of finished calls. Our `exec` is
  replay-safe because the runner knows each command by its id: after a restart we ask for the same command again and
  get its result. It is never started twice (5.1).
- If only the script's object fails, the script ends with an error and is not replayed. The model decides what to
  do next.
- The name `codemode` is fixed in Pi. We keep it. Function names are flat (`sandbox_exec`), because Pi has no nested ones.
- Every function of ours reacts to an abort. Otherwise a script that ran out of time ends, but the run waits for the call.

### 3.1 Progressive disclosure

| Level | What the model sees | When |
|---|---|---|
| 0 | Full types of `sandbox`, the API almost every task needs | Always, in the prompt |
| 1 | One line per namespace: name and description | Always, in the prompt |
| 2 | A namespace's types, or only its tool names if it is large | A script calls `api("github")` |
| 3 | One tool's full description and types, or search results | `api("github.create_issue")`, `api({ query: "..." })` |

- Levels 1 to 3 are Pi's own. For level 0 we render the types into our own prompt section from the same schemas,
  because Pi's `inlineBudget` is only a token limit and does not guarantee which tools fit.
- Every tool except the `sandbox_*` ones and the skill tools must belong to a namespace. Pi lists a tool without one by name
  in the prompt, which grows with every tool.
- Looking up and calling take two scripts, because the model has to read the types first. A `SKILL.md` can
  include the types it needs and save that step.
- A tool the principal may never use is not registered for the session, so it is neither listed nor found.
- What was looked up stays in the transcript until compaction. After that the model looks it up again.

## 4. Quotas

| Limit | Default | Enforced by |
|---|---|---|
| CPU per script | 100,000 interrupt polls; about 10 s in Pi's benchmark on Cloudflare | QuickJS Durable Object |
| CPU per request | `cpu_ms` 60,000, above the poll budget | Cloudflare, last resort |
| Memory per script | 32 MiB; all scripts in one isolate share 128 MB | QuickJS Durable Object |
| Total time per script | 1 hour | our `beforeTool` hook, then Pi |
| Output to the model | 10,000 tokens (estimated) | our `beforeTool` hook, then Pi |
| `store()` | 256 Ki characters per value, 1 Mi in total | QuickJS |
| Sandbox calls per script | 100, at most 10 at once | our `sandbox` tools |
| Time per command | 2 min, at most 10 min; longer requests are refused | our `sandbox` tools and the runner |
| Output per command | stopped at 1 MiB; at most 64 KiB returned, beginning and end | the runner |
| Size per file read or written | 256 KiB | our `sandbox` tools and the runner |
| Sandboxes per session | `max` of the pool | our `sandbox` tools |
| Tool rounds per run | 50 | Pi, `maxTurns` |
| Output per model request | 32,000 tokens, thinking included | the meter around the model provider (9.1) |
| Money for the model, per deployment | $5 in any 7 days, $10 in any 30 days | the treasury (9.1) |

- **Script options.** The model can set `timeout_ms` and `max_output_tokens` in a script's first line, and Pi treats
  our values only as defaults. Our `beforeTool` hook rewrites that line: missing values are added and larger ones
  reduced. Pi keeps the original deadline across a restart.
- **Every outside call has a deadline,** including `status`, `destroy`, skill reads and any tool a user adds.
- **Counting survives a restart.** Replay returns finished calls without running our code again, so a counter in
  memory would start from zero. Each call is admitted in one storage transaction, keyed by Pi's task id for the
  script and for the call. That transaction counts the script's rows, and adds the call's row when one of the 10 slots
  is free. There is no separate counter: reading at most 100 rows is much cheaper than writing one.
- A replay uses CPU again, so the CPU limit applies to each run of a script, not to all runs together.

## 5. Sandboxes

```ts
{
  hawk: { provider: runner({ connect: throughVpc(service, token) }), about: "...", max: 5 },
  cloud: { provider: containers((key) => env.BOX.getByName(`box/${key}`), { size, downloads }), about: "...", max: 3 },
}
```

The places come from `sandboxes` in the settings, and the first one is the default. `service` is a Workers VPC binding to the runner on one
machine. `token` is a binding that issues short-lived identity tokens. Neither is a stored secret.

What scripts can call:

```ts
declare const tools: {
  sandbox_list(a: {}): Promise<{
    sandboxes: { id: string; from: string; status: "available" | "unavailable" | "unknown" }[]
    pools: { from: string; about: string; free: number }[]     // what sandbox_create accepts
  }>
  sandbox_create(a: { id: string; from?: string }): Promise<{ id: string }>   // default: the first pool
  sandbox_exec(a: { id: string; command: string; cwd?: string; timeout_ms?: number }):
    Promise<{ exitCode: number; stdout: string; stderr: string; stopped?: string }>   // why it was ended early
  sandbox_read(a: { id: string; path: string }): Promise<{ content: string }>
  sandbox_write(a: { id: string; path: string; content: string }): Promise<{ bytes: number }>
  sandbox_destroy(a: { id: string }): Promise<{ id: string }>
}
```

A command that exits with an error code is a normal result, not an exception. A file over the size limit is
refused, never cut silently.

What a provider implements:

```ts
interface SandboxProvider {
  readonly kind: string
  open(key: string, signal: AbortSignal): Promise<string>      // same key, same sandbox
  status(ref: string, signal: AbortSignal): Promise<"available" | "unavailable" | "unknown">
  run(ref: string, op: string, command: Command, signal: AbortSignal): Promise<CommandResult>
  stop(ref: string, op: string, signal: AbortSignal): Promise<void>
  read(ref: string, path: string, signal: AbortSignal): Promise<Uint8Array>
  write(ref: string, op: string, path: string, data: Uint8Array, signal: AbortSignal): Promise<void>
  destroy(ref: string, signal: AbortSignal): Promise<void>
}
```

`op` is unique within one sandbox. The same `op` is the same command: it is never started twice and gives the same result.
A write with the same `op` also happens once, so that repeating it cannot undo a later change.
How a provider waits for many commands at once is its own matter.

Every method may be repeated safely. The provider package does not import Pi.

### 5.1 The runner

A small Rust program on the machine. systemd listens on loopback for it, so it has no network of its own. `cloudflared` connects it to Cloudflare with
outgoing connections; no port is opened. A session opens one WebSocket to it, with an identity token.

| Message | Meaning |
|---|---|
| `open`, `status`, `destroy` | Create, look up or remove a sandbox |
| `run` | Start a command, or find it. A known `op` is not started again. The answer comes when the command ends |
| `stop` | Stop a command and all its children |
| `read`, `write` | One file of at most 256 KiB |

- **Connection lost, session restarted, new release:** commands keep running. The session connects again and repeats every
  message that has no answer, which is always safe.
- **Nobody waits for a command for 2 minutes:** the runner stops it. A lost or stopped session leaves no work behind.
- **Restart of the runner:** systemd ends all virtual machines. Their commands are reported as `lost` and never started
  again, because the runner writes each `op` to disk before it starts the command.
- **A command stopped while it waits for its turn** is recorded like one that had started. It never starts later.
- **A lost connection** is replaced after a growing pause. After 8 connections in a row without an answer, calls fail.
- Only waiting ends with a connection. Everything else, such as removing a sandbox, always runs to its end.
- After 15 minutes the runner closes the connection, and the session has to show a new token.

**Efficiency.** Measured from a Durable Object in the west of the USA to Hawk. A round trip takes 240 to 360 ms, depending on the
hour. Data to Hawk is slow, 50 to 200 KB/s; data from Hawk is fast.

| What we do | When | Why |
|---|---|---|
| One WebSocket | From the first request | A separate request takes twice as long as a message. Ten at once took 1,000 ms instead of 260 |
| Connect early | When a run begins | The model needs longer than the connection. The object is awake anyway |
| Close | When the run ends, or after 60 s without use | An open socket keeps the object awake |
| gzip | Messages over 1 KB, both ways | 256 KiB of source text took 0.6 instead of 1.7 s |
| Send content once | Files from 4 KB, per connection | A skill for five sandboxes crosses the slow line once. Never shared between sessions, so none learns what another has |
| Notice silence | No answer to a ping for 25 s | Broken connections often do not say so |

Tried or considered, and not used: QUIC (not faster, less stable), several connections for one file (sometimes a little faster,
sometimes ten times slower), R2 for large files (Hawk downloads from it just as slowly), raising concurrency automatically (Carrack
measured that it makes transfers slower), letting objects sleep during a command (the daily limit on active time already
keeps the cost within the included amount: 5 hours a day are about 140,000 of 400,000 GB-s a month).

### 5.2 One virtual machine per sandbox

A sandbox is a disk file of fixed size. Its space is taken from the machine when it is created, so sandboxes that fill up
later cannot fill the machine. When a command or file access needs it, the runner starts a Firecracker virtual
machine with that disk, in about 0.3 s. After a minute without use the machine ends and only the file remains.

Why not bubblewrap, as planned before: its commands would share the kernel of the host, so one kernel bug would open the
whole machine. It also needs a file system quota, and would show the host's `/nix/store` with its configuration.

**We assume that everything in a sandbox is hostile, also as root in the guest.** What stands in its way:

| Layer | What it does |
|---|---|
| Guest | Commands run as an ordinary user, in a cgroup with limits. This keeps the sandbox usable; it is not the border |
| Virtual machine | **The border.** Own kernel, two disks and a socket to the runner. No network device, no console, no nested virtualization |
| Firecracker's seccomp filter | The program that runs the machine can use only a few system calls |
| Landlock | That program can write only to its own disk, make sockets only in its own directory and open `/dev/kvm`. No TCP, no signals to others |
| Extra seccomp filter | That program can make no network socket and connect to nothing, not even to the socket of another sandbox, whose name it cannot guess either. For `cloudflared` it leaves only plain TCP: Landlock's rules for ports know neither UDP nor MPTCP |
| systemd | Own user, no capabilities, none of the host's files, no network, limits for all sandboxes together |

If a layer cannot be applied, the machine does not start. The runner treats every answer from a guest as hostile: sizes and
times are limited, and a guest that does not follow the protocol is ended. The runner never mounts a sandbox's disk.

- The owner of the machine sets limits in its NixOS configuration. A request can only ask for less.
- **No network in sandboxes.** The machine's owner can allow two kinds of downloads: public npm packages and public GitHub repositories.
  They go through a read-only gateway, see [downloads](downloads.md). A sandbox with downloads must not hold secrets.
- Tools come from a read-only image that we build: bash, git, node, python, gcc and more.
- Background processes end with their command.
- When a limit stops a command, the result says which one.
- An idle sandbox uses only disk. It is removed with its session, or after 24 hours without use.
- At most 10 sandboxes exist on the machine and 5 run. A sixth replaces an idle one, or waits up to a minute.

**The tunnel is confined too.** Who controls the Cloudflare account decides where a tunnel leads, and `cloudflared` could
reach every service on the machine and in the local network. Here systemd limits it to Cloudflare's addresses and loopback, and
Landlock to the ports of Cloudflare and the runner.

**The runner has no way out.** Another small service fetches Cloudflare's public keys every 10 minutes and stores them in a file.

What remains: a bug in KVM itself, side channels of the processor, and denial of service within the limits. So these
sandboxes are for our own agents that may have been misled, not for renting out to strangers.

### 5.3 Cloudflare Containers

[Containers](containers.md) describes the use. Each sandbox is one Durable Object, `Box`, which owns one container.

- **A command starts at most once.** `Box` stores the `op` before it sends the command into the container, and the result afterwards. After a
  restart of the object it only asks for that `op`. If the container does not know it, or is gone, the answer is `lost`.
- **The agent in the container** is one file of plain Node, passed on the command line, so it comes with each release and not with an image. It
  runs with the rights of the commands. `Box` therefore treats its answers as data, and limits and checks them.
- **No image of our own.** Building one needs Docker where `apply` runs, and a registry. Instead one object, `base`, installs the tools into
  Cloudflare's image and saves a snapshot that all sandboxes start from. It can reach Debian's servers only, and no command of a model runs there.
- **Idle.** One alarm saves a snapshot after 5 minutes and ends the container. What was changed since the last snapshot exists only in the running
  container, and `Box` writes that down before the first change. So it knows when files were lost, and says so instead of using old ones.
- **Waiting** is done in questions of 20 seconds. A command that nobody has asked about for 2 minutes is stopped.
- **The network is off.** With `downloads`, Cloudflare passes requests to two hosts to our Worker, with the rules of `runner/fetch`.
  The host comes from a header that the program chooses, so the rules and the target are taken from the same value.

Measured on 2026-12-29 with real containers: 27 s to make the base on a `standard-2`, 2 to 5 s to start from it, 3 to 10 s to save a snapshot. A
command went on through a new release and ran once. One that used too much memory was reported as `memory`, and the sandbox still worked.

### 5.4 E2B later

The interface fits: `start` is a background command and `wait` reconnects to it. Points already checked for then:
always set `allowPublicTraffic: false`, command timeout and lifetime; use `idempotencyKey`, which expires; stream
output with `retainOutput: false`; `kill` may not end child processes; idle time costs money.

## 6. Skills

Skills use the standard `SKILL.md` folders, stored in R2. The Agents SDK has a Pi extension for them.

1. The system prompt lists only names and descriptions.
2. A script calls `tools.activate_skill({ name })` for the instructions and `tools.read_skill_resource()` for
   other files.
3. To run a skill's bash or Python script, `tools.sandbox_install_skill({ id, name })` copies its files into a
   sandbox and returns the directory. It counts as one call and takes at most 100 files and 2 MiB.

The SDK returns the extension as a plain object. We keep its tools and replace its prompt section, which tells the
model to call `activate_skill` directly. It reads its sources once at startup. Skills belong to a release (section 12.1),
so a session has the new ones after it restarted with that release.

## 7. System prompt

Entirely ours, built from Pi sections in this order: role, rules for scripts and sandboxes, Pi's generated
`codemode` section, skills, the user's own instructions.

Nothing that changes often goes in it, because that can invalidate the prompt cache. Time and sandbox status come
from scripts, such as `tools.sandbox_list()`.

## 8. Security

- **One owner, one token per machine.** The Worker stores only the hash of a token, which ends and can be revoked. Services can let the
  owner in with signed tokens of their own (12.2, 12.3).
- A script has no network, files, environment or keys. It can only call the functions we give it.
- Every sandbox call goes through one function: check the principal, ask the policy, check the quota, write an
  audit record, call the provider, record the result. This function lives in the sandbox package, not in a Pi
  hook, so no harness configuration can skip it.
- **The runner checks every request itself.** It accepts only a token signed by Cloudflare for our Worker's id and
  this machine's own audience. The tunnel alone gives no access. The token proves which Worker is calling, not which
  session; the runner trusts our Worker for that.
- Whoever can deploy that Worker, or controls the Cloudflare account, can run commands in sandboxes, within the limits that
  the machine sets. The way from there to the machine itself is what section 5.2 closes.
- **Logs hold nothing of a conversation.** An error can quote a prompt, an argument or a result. So `log.ts` replaces the console of the
  whole Worker: of an error it writes the kind, flags, numeric codes and stack frames, never the message. The runtime logs by itself what is
  thrown out of an object, so the methods of our objects throw only an error without content. The script Worker keeps no logs.
- **A container** reaches only our Worker, and only if `downloads` is on. The separation from others is Cloudflare's.
- **The command removes control sequences** from everything it shows a person, as `acp-cli` does. Otherwise a hostile package could write to the
  clipboard or change what the terminal shows. With `--json` nothing is removed.
- Sandbox keys are random and the runner names directories by their hash, so a request cannot choose a path.
- A policy answers allow or deny and is asked at every call. A revocation takes effect at the next call; a command
  already running can continue for at most 10 minutes. Stopping the session ends its commands within 2 minutes even
  if the stop request is lost.
- Text from skills, files and commands is untrusted. It can make the model misuse a function it already has,
  never obtain a new one.

Approval by a person is needed only once an agent gets access to real files or services of a machine. That is not
part of v1.

## 9. Cost on Cloudflare

List prices on 2026-12-23. The included amounts are shared with everything else on the account.

| Part | Price | One task of 10 minutes |
|---|---|---|
| Workers Paid plan | $5 per month | |
| Two Durable Objects | 400,000 GB-s per month included, then $12.50 per million | awake the whole time: 154 GB-s, about 2,600 tasks per month are included |
| Rows written | 50 million per month included, then $1 per million | at most 6,500 in a local test, about 7,700 tasks per month are included |
| Requests to Durable Objects | 1 million per month included, then $0.15 per million | small |
| Workers VPC | Free during the beta; later price unknown | |
| Containers, only if used | By the second: $0.0000025 per GiB of memory, $0.00002 per used processor | `standard-1`: at most about $0.012. Not part of `budgets` |

Stage 0 measured 20 short tasks: 1.7 GB-s and 930 rows written on average, so the included amounts cover about 53,000 of
them per month. A 5-minute command costs 72 GB-s.

So the expected cost without containers is the $5 plan. Duration beyond the included amount is billed in whole units, so the first step is
$12.50.

Rules that keep it there:

1. **Idle sessions sleep.** Client connections use WebSocket hibernation. One connection that prevents it costs
   332,000 GB-s a month, most of the included amount.
2. **Waiting is the main cost,** because both objects stay awake during a command. The limit on active minutes bounds it, so we do
   not need Pi's park mechanism, which would let both objects sleep.
3. **No forgotten timers.** A pending timer keeps the object awake. In stage 0 one uncleared 40 s timeout tripled the duration.
4. **Few writes.** Command output is stored once, at the end, not piece by piece.
5. **A run cannot go on forever.** Besides the quotas in section 4, each session in total and each day has a limit on active
   minutes, by default 60 and 300. Money for the model has its own limit (9.1).
6. **An alert at Cloudflare,** not a hard spending limit: that limit covers the whole account and would also stop
   other projects.

### 9.1 Budgets for the model

`budgets` in `skymote.jsonc` lists sliding windows, for example `{ "window": "7d", "usd": 5 }`. All of them apply, to all
sessions of the deployment together. `Treasury`, one object per deployment, keeps the account; at its first use it takes over what the owner's directory had counted. `model.price` holds the price of `model.id`; the two must be changed together. Workers AI has no
spending limit of its own.

- **Reserve, then settle.** A wrapper around the model provider sees every request, also retries and compaction. Before
  sending, it books the highest possible cost in the treasury: half the request's bytes as input tokens, and the longest
  answer. Afterwards it replaces that by the reported use. Sessions running at the same time therefore cannot exceed the
  budget together.
- **Unknown means expensive.** If the use is not known, for example after a crash or an abort, the reservation stays. A
  request rejected with a 4xx status costs nothing.
- **No budget, no request.** Wrong settings or an unreachable treasury stop requests.
- **One row per hour.** An hour counts until all of it has left the window. Room comes back up to an hour late, never early.
- **When the budget is used up,** new prompts are refused and a run ends at its next model request. The answer says when
  there is room again. Commands that are already running finish.
- **It is an estimate** from tokens and list prices. The bill can differ, and unusual input such as random data can cost
  more than was reserved; it is then settled at its real cost.

- **A session of a host also has an allowance** (12.3): a total for its `sid`, checked in the same transaction as the budgets. It is a total and not
  an amount to add, so a repeated or late token grants nothing twice. Deleting conversations does not reset it.

## 10. Storage, indexes and cleanup

**One Durable Object per session, one directory object per user.** Each
session has its own small database, so no query ever reads another session's rows, and deleting a session means
deleting its whole database. Pi cannot delete a conversation inside a shared database.

### 10.1 What is stored where

| Where | Data | Written |
|---|---|---|
| Session object, Pi's tables | Transcript and running tasks | By Pi |
| Session object, `calls` | One row per sandbox call: script, call, sandbox, state, deadline, result code. It serves quota, recovery and audit | Twice: at the start and at the end |
| Session object, `sandboxes` | Key, state, lifetime | When it changes |
| Directory object, `sessions` | Id, title, state, last activity, size, active minutes | When a run starts or ends, not per message |
| R2 | Skills and manifest of each release | By `skymote apply`, once |

### 10.2 No full scans

| Query | Index |
|---|---|
| A user's sessions, newest first | `(updated_at DESC, id)`; pages continue after the last row seen, never with `OFFSET` |
| Open one session | Primary key |
| Calls of one script, for the quota and to stop commands it left behind | Primary key `(script, call)`; at most 100 rows |

- Every index costs one more written row per change, so each one needs a query that uses it.
- A test runs `EXPLAIN QUERY PLAN` on each of our statements and fails on a full scan.
- Pi's own statements were checked the same way: none scanned a full table in the local test.
- The SDK's job table has no index on time. That is fine with a few jobs per session. The directory must therefore
  never hold one job per session.
- Searching titles or transcripts is not part of v1. It would need a full-text index.

### 10.3 Cleanup

| Data | Removed |
|---|---|
| Sandbox | With its session, or after 24 hours without use |
| Session | 30 days after the last activity, or `sessions.keepDays`, unless pinned; or at once when the user deletes it |
| Session that never got a prompt | After 1 day. It is not listed |
| Active minutes per day in the directory, money per hour in the treasury | After 1 year |

**A session cleans up itself.** It has one job at its expiry time. Activity does not move the job, which would cost a
write each time. Only if `keepDays` became shorter, the next prompt brings it forward. When the job runs, it asks the directory, which either marks the session for deletion or answers with
the new date. An unused session is therefore woken about once, and nothing searches for expired sessions.

Deleting is a sequence that can be repeated after a crash:

1. The directory marks the session `deleting`. It disappears from the list and accepts no new requests.
2. The run is aborted and its sandboxes are destroyed. If the machine is offline, its own 24-hour rule removes them.
3. The session closes its connections and calls `lifecycle.disableAlarms()`, `lifecycle.dispose()` and `storage.deleteAll()`.
4. The directory removes the row. It sets an alarm before step 1, so an interrupted deletion continues after a minute, and
   after that once a day while any row is still `deleting`. A partial index finds those rows.

A step that fails does not stop the deletion. Only the directory deletes; a session never deletes itself from inside its
own job. Requests go through the directory first, so an old link cannot create a deleted session again.

**No archive to R2.** A task added about 130 KB in the local test, without long texts. Even 1,000 sessions of 2 MB fit
into the 5 GB that are included, and more costs $0.20 per GB and month. An archive would save almost nothing and need its own code. Cleanup is
there for order and privacy, not for cost.

**Long sessions.** Pi keeps finished tasks and old messages; compaction only shortens what the model sees. At 500 MB the
user gets a warning, at 1 GB the session accepts no new prompt. The hard limit of Cloudflare is 10 GB.

## 11. Agent Client Protocol

`/acp` speaks version 2 of the [Agent Client Protocol](https://agentclientprotocol.com) over a WebSocket, one message per text
message. The first client is `acp-cli`, which `skymote chat` starts. The Worker checks the token before it looks at anything else.

**One Connection object per socket.** It knows the protocol; the Session object knows the conversation. The Connection stores
nothing: whether the handshake is done and which sessions are open (at most 32) is attached to the socket, so it survives
sleep. The official SDK keeps its state in memory, so we use only its types and a small dispatcher of our own.

**Updates.** A Connection subscribes at the Session with its name, which the Session stores. The Session remembers for each
subscriber what it was told, and sends the difference to what is true now. A replay is the same thing for somebody who knows
nothing. So a replay during work needs no separate buffer, and a slow client gets fewer, larger pieces. A subscription ends with
the socket, or when a delivery finds the Connection gone.

- **After a crash** the Session tells everyone again what happened since the last moment at which everyone had everything. That
  moment is stored before Pi gets a prompt, and removed only after the end of the run was delivered. A durable job wakes the
  object for that if nothing else does.
- **A client that cannot be told is dropped:** its socket is closed. It connects again and asks for a replay. It is never left
  connected without updates.
- **A client that does not read** would fill the memory of its Connection, because a socket accepts everything. So after
  500,000 characters the Connection sends the request `_skymote/read` and waits up to 25 s for any response. A client that does
  not know the method answers with an error, which is enough.

| Part | How |
|---|---|
| Message IDs | `e<entry>` for a prompt, `t<task>` for an answer, `t<task>/<call>` for a tool call. Streaming and final text share one |
| `session/new` | Creates the session in the directory as `new`. The first prompt makes it an ordinary one, named after its first line |
| `session/prompt` | Answered when the prompt is in the conversation. `idempotencyKey` becomes Pi's operation id, which Pi remembers as long as the session: the same key gives the same answer, also after a restart |
| Prompt during work | It waits, and joins the run at its next step. Cancel drops it, and its request ends as cancelled. A prompt that was cancelled before it reached the Session never runs |
| An outcome we do not know | The socket is closed instead of answering with an error, because an error would mean that the prompt did not arrive |
| Content | Text and links, at most 500,000 characters as JSON. Links are never fetched. Unknown fields are dropped. Anything else is refused, and so are MCP servers except those allowed by `hostTools` |
| Working directory | Only `/` |
| `session/close`, `session/delete` | They end the work. Everybody who watches gets the final state first |

**After an interruption** a client can ask for everything after an entry (`replayFrom: { type: "_skymote/after", entry }`). The Session goes back to the
last prompt before it, because an entry in the middle of a run cannot be told without the calls it belongs to.

More extensions: `_skymote/pin` pins a session, `_skymote/authorize` renews the token of a host, and `"skymote/keepsPrompts": true` in the session capabilities tells a client
that it may repeat an uncertain prompt with the same key.

After a run that failed, prompts that wait still run (`afterFailedRun: "continue"`). Otherwise they would stay without an answer.

## 12. Packages

| Package | Contents |
|---|---|
| `skymote` | The Worker: identity, directory, session, prompt, `sandbox` functions, skills, events. Also the `skymote` command |
| `@skymote/sandbox` | Provider interface, checked path with policy, quota and record, checks for any provider, provider in memory |
| `@skymote/script-worker` | The QuickJS Worker to deploy, with its limits |
| `@skymote/sandbox-runner` | Provider for our runner |
| `@skymote/sandbox-container` | Provider for Cloudflare Containers: the agent inside, the object around it, the base, and the rules for downloads |
| `skymote-runner` | `runner/` and `nix/`: the runner, the program inside a sandbox, its kernel and image, a NixOS module |

### 12.1 Deployment

`skymote apply <directory>` deploys what a directory says. [Deploy](deploy.md) describes the use; the reasons are:

- **The live Worker is the record.** Its variable `RELEASE` names the running release, and its bindings are compared directly, so a
  change made in the dashboard is found. There is no second record that could be wrong.
- **A release never changes.** Its name is the digest of the settings, instructions, skills and both built Workers. Its manifest is
  uploaded last, so one without a manifest is incomplete. The deployment of the main Worker is the only switch.
- **The script Worker is named by its content,** because a script cannot go on in another version. It is deployed only if that
  name does not exist. After the switch the one that was bound before is deleted, if its name is ours.
- **The digest does not depend on the place.** Wrangler writes the way from the configuration to the source into the code; it is
  left out of the digest. Otherwise every checkout would be another release.
- **Access is confirmed separately,** and `apply` does not touch secrets.
- **A plan** is the digest of the live version, the release and the changes. So what a person has agreed to is what an agent deploys.
- Two runs at once: the live version is checked again right before the switch. A small window remains, because Wrangler has no
  conditional deployment.

### 12.2 Access

`Access`, one object per deployment, holds the machines: name, SHA-256 of the token, end, last use. The Worker asks it at each request. A connection
asks again before it handles any message, and before it sends something if the last answer is older than 60 seconds. If it cannot answer, nobody gets in.

- **Adding a machine** needs the right to set secrets of the Worker. The digest of a new token is put into the secret `ENROLL_<id>` for a
  moment, the token claims it at `POST /enroll`, and the secret is deleted. An id counts once. So no token can create another one, and there is
  no key to set up before.
- **Its own token per machine** proves only that the token is there, not that it is the same machine. A copy works until it is revoked or ends.
- `OWNER_TOKEN` is the older, shared token. `skymote machines` shows when it was last used. It goes away when nobody needs it.

### 12.3 Hosts

A host decides who and how much, Skymote does the work and keeps to it. [Hosts](hosts.md) has the contract; the reasons are:

- **Every `sid` has its own objects,** called `<host>~<user>~<sid>`. A token therefore cannot name the conversation of another one, and no
  operation has to remember to compare. Names of hosts and users contain neither `~` nor `/`, so these never meet the objects of a user. The price: the limit
  of active minutes per day also counts per `sid`.
- **An allowance in advance,** instead of asking the host before each request. So work goes on while the host is away, and it needs no address.
- **Nothing is stored about tokens.** The Worker checks the signature. The connection keeps what the token said, and compares it with the time and with
  `access.hosts` at every message and delivery. An object that is awake can see a new configuration up to 5 minutes late.
- **Only `/acp` and `/host/session`** take such a token. The routes for machines, and those that manage access, refuse it.
- **A stolen private key** makes its owner any of the host's users until it is removed, within `budgets`.

**Read-only host tools.** A host answers MCP over ACP. Discovery has ten seconds and uses only the server id.
The session keeps the latest offer and its connection, and separately the definitions installed when a run starts.
A prompt joining the run keeps its functions. Each read needs the same definition on the latest connection.
Resuming replaces the offer, even with an empty list. Losing the socket fails reads immediately. A session restart
can repeat a read with a new request id and the same admission row. Access is checked at send and receipt.

A session runs two reads at once. Waiting counts toward the 30 seconds. Each script has 100 calls, with 64 KiB of
arguments and 256 KiB per answer. Each server has at most 64 tools and all definitions together fit in 256 KiB.
Scripts get checked structured data for a declared output schema, otherwise content blocks and optional structured data.
The call table records names, argument digest, timing, size, outcome and skipped block count. Errors use fixed hints.
A script can still return what it reads to the model.

### 12.4 The command

It is made for agents first, and people get the same with nicer output: one JSON value with `--json`, errors with a fixed code and a hint what to do,
exit codes, and no question that a program would have to answer. What cannot be undone, costs access or changes the deployment ends with exit
code 3 instead, and says how to go on after the owner has agreed. Tokens are printed only on request, because an agent's output is stored.

## 13. Plan

| Stage | Work | Done when |
|---|---|---|
| 0. Feasibility | Throwaway tests on Cloudflare | Done, see [the results](stage-0.md) |
| 1. Harness | Done, see [the results](stage-1.md). Pi, one tool, prompt, skills, quotas, directory, cleanup, an in-memory provider | An agent finishes a task with a skill; each quota in section 4 that needs no real sandbox stops a hostile script while the session still answers; a crash at each step of deletion leaves nothing behind; no statement of ours scans a full table |
| 2. Sandboxes | Done, see [the results](stage-2.md). Runner on Hawk, checked path, pool, `sandbox_install_skill` | A script runs tests in 5 sandboxes at once; a restart of the session keeps a command and its result; killing the runner or cutting the network leaves no process; a request with a wrong or missing token is refused; reads outside the listed paths, the local network and a memory overrun fail; a separate security review |
| 3. As needed | ACP with the owner token (done). Several places at once and Cloudflare Containers (done). E2B, approval, Cardea sign-in | A new provider needs no change elsewhere |

## 14. Risks

- **Pi Durable is experimental.** Version 1.0 is from October 2026, and most minor releases since have had breaking changes.
  Stored data cannot always be read by an older version, so a bad upgrade is fixed forward. We pin versions
  (Agents SDK 0.38 needs Pi 1.11) and keep our own code outside Pi where possible.
- **An upgrade can end running scripts.** Pi refuses to replay a script on a different code mode version and
  returns an error to the model.
- **The connection to Hawk is slow.** Every round trip takes 0.25 to 0.4 s, because Hawk reaches Cloudflare through a proxy. Agents that move large files between machine and session will feel it. Work should stay
  inside the sandbox, and only small results come back.
- **Workers VPC is in beta.** Its API and price can change. Only the provider's connection code depends on it; the
  runner is a plain HTTP server that any other tunnel could reach.
- **Our machine must be online.** If it is not, `list()` says `unavailable` and calls fail by name.
