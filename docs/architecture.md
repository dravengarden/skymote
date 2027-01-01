# Architecture

How Skymote is built today: its parts, the way of a prompt and of a command, where data lives, and who trusts whom. The reasons, limits and
measurements are in the [design](design.md); this page links to them.

## In one minute

- The **agent loop** runs in a Cloudflare Durable Object, one per conversation. Closing your laptop does not matter to it.
- The model has **one tool**: it writes JavaScript. The script runs in QuickJS, in another Worker, and can only call the functions it is given.
- **Commands run in sandboxes**, never next to the loop: virtual machines on your server, or containers on Cloudflare.
- Everything that can be cut off has an id under which it can be **asked for again**. So a restart continues the work and repeats no command.

## The parts

```mermaid
flowchart TB
  cli["skymote, acp-cli,<br>another ACP client"]
  host["A service with<br>its own users"]

  subgraph cf["Your Cloudflare account"]
    worker["Worker<br>checks the token"]
    access[("Access<br>machines")]
    connection["Connection<br>one per socket"]
    directory[("Directory<br>one per user")]
    session[("Session<br>one per conversation:<br>loop, transcript, checks")]
    treasury[("Treasury<br>budgets")]
    script["Script Worker<br>QuickJS"]
    skills[("R2<br>skills")]
    ai["Workers AI"]
    box[("Box<br>one per container")]
    container["Container"]
  end

  subgraph own["Your server"]
    tunnel["cloudflared"]
    runner["Runner"]
    vm["Virtual machines<br>one per sandbox"]
  end

  cli --> worker
  host --> worker
  worker --> access
  worker --> connection
  worker --> directory
  worker --> session
  connection <--> session
  session --> treasury
  session --> ai
  session --> skills
  session <--> script
  session --> box --> container
  session -- "Workers VPC" --> tunnel --> runner --> vm
```

A cylinder keeps data. `cloudflared` opens the tunnel from your side, so your server needs no open port.

| Part | What it does | Code |
|---|---|---|
| Worker | The only entrance. Finds out who is asking, then passes the request on | [`worker.ts`](../packages/skymote/src/worker.ts) |
| `Access` | One object. Machines, the hash of each token, and when it ends | [`access.ts`](../packages/skymote/src/access.ts) |
| `Directory` | One object per user. The list of sessions and their active minutes. It alone deletes sessions | [`directory.ts`](../packages/skymote/src/directory.ts) |
| `Session` | One object per conversation. Runs the loop ([Pi Durable](https://github.com/earendil-works/pi)) with its parts. One part is the sandboxes: it checks and records each call | [`session.ts`](../packages/skymote/src/session.ts) |
| `Connection` | One object per WebSocket. Speaks the [Agent Client Protocol](https://agentclientprotocol.com) and knows nothing of the work | [`acp/`](../packages/skymote/src/acp/) |
| `Treasury` | One object. Books what the model may cost before a request, and what it did cost after it | [`treasury.ts`](../packages/skymote/src/treasury.ts), [`meter.ts`](../packages/skymote/src/meter.ts) |
| Script Worker | Runs the model's scripts. A Worker of its own, because a script that computes blocks its thread | [`script-worker`](../packages/script-worker/) |
| `Sandboxes` | The only way from a script to a sandbox: policy, quota, record, deadline | [`sandboxes.ts`](../packages/sandbox/src/sandboxes.ts) |
| `Box` | One object per container. Starts it, saves its disk, and remembers its commands | [`sandbox-container`](../packages/sandbox-container/) |
| Runner | A Rust program on your server. Checks the token again, and runs commands in Firecracker virtual machines | [`runner/`](../runner/) |

## Why code

An agent usually answers with a tool call in JSON, reads the result, and answers with the next one. In [CodeAct](https://arxiv.org/abs/2402.01030) the action
is a piece of code. The paper used Python, and found up to 20% higher success rates than with JSON or text. Skymote uses JavaScript in QuickJS:

| | One tool call after another | A script |
|---|---|---|
| Three sandboxes, a command in each | Six calls, and the model reads six results | One script, one result |
| Loops and conditions | The model decides again each time | Part of the script |
| Long output | Goes into the conversation | Stays in the script unless it returns it |
| Many functions | Each one is described in the prompt | Looked up with `api("<namespace>")` when needed |

- The model is offered `codemode` and nothing else. Functions such as `sandbox_exec` can be called by a script only.
- The script decides, the sandbox works. Shell commands never run in QuickJS, and scripts never run in a sandbox.
- A script is limited in processor time, memory, total time and output. See [quotas](design.md#4-quotas).
- After a restart the script runs again from the start, and finished calls return their recorded results. So it arrives at the same place
  without doing the work twice.

More: [the one tool](design.md#3-the-one-tool), [looking up functions](design.md#31-progressive-disclosure).

## The way of a prompt

```mermaid
sequenceDiagram
  autonumber
  participant C as Client
  participant W as Worker
  participant S as Session
  participant T as Treasury
  participant M as Model
  participant Q as Script in QuickJS
  participant B as Sandbox

  C->>W: prompt, with the token of this machine
  W->>S: only if the token and the session are valid
  S->>S: active time and room left?
  S->>T: is there money left?
  S->>S: store the prompt
  S-->>C: accepted
  loop until the model has an answer, at most 50 times
    S->>T: reserve the highest possible cost
    S->>M: conversation, and one tool
    M-->>S: a script
    S->>T: replace it by the real cost
    S->>Q: run the script
    Q->>S: tools.sandbox_exec(…)
    S->>S: policy, quota, record
    S->>B: command, with its id
    B-->>S: exit code and output
    S-->>Q: result
    Q-->>S: only what the script returns
  end
  S-->>C: answer
```

- The client may leave after step 6. The answer waits in the session.
- One script can make up to 100 sandbox calls, 10 of them at once. The model sees none of the steps between, only what the script returns.
- If the treasury does not answer or the money is used up, no request goes to the model. See [budgets](design.md#91-budgets-for-the-model).

## The way of a command

A command has the id `<script>/<call>`, called `op`. Both numbers come from Pi's stored tasks and stay the same after a restart.

1. `Sandboxes` asks the policy, takes one of the 10 places, and writes a row with this id, in one transaction with the count.
2. The provider sends `run` with the `op`. Repeating it is always safe.
3. The runner, or `Box`, **stores the `op` before it starts the command**. If it already knows the `op`, it starts nothing, and waits for the
   result or returns it.
4. The result goes back to the script, shortened to 64 KiB for each of the two outputs, and the row is closed.

So the command starts at most once. If nobody can say how it ended, the answer is `lost`. It is not tried again, because it may
already have changed something. What to do then is for the model to decide.

| What fails | What happens |
|---|---|
| The client disconnects | Nothing. It can ask for everything after the last entry it knows |
| The session restarts, or a new release goes out | Pi runs the script again with the recorded results of finished calls. An open command is asked for by its `op` |
| The script's object fails | The script ends with an error. Its open commands are stopped |
| The connection to your server breaks | It is opened again, and everything without an answer is sent again. After 8 vain attempts the calls fail |
| Nobody asks for a command for 2 minutes | The runner, or `Box`, stops it |
| The runner restarts | All virtual machines end. Their commands are `lost`; the disks remain |
| A container disappears | Its commands are `lost`. The next one starts from the last snapshot, and is told if changes are missing |

More: [the runner](design.md#51-the-runner), [containers](design.md#53-cloudflare-containers).

## Sandboxes

Every place implements the same interface, [`SandboxProvider`](../packages/sandbox/src/provider.ts), and must pass
[the same checks](../packages/sandbox/src/conformance.ts). A new place needs no change elsewhere.

| | Your server | Cloudflare |
|---|---|---|
| Sandbox | Firecracker virtual machine | Container, in a virtual machine of Cloudflare |
| Way there | One WebSocket per session, through the tunnel | The object `Box` |
| Start | About 0.3 s | 2 to 5 s |
| Idle | The machine ends after 1 minute, the disk stays | Snapshot after 5 minutes, then the container ends |
| Removed | With the session, or after 24 hours without use | With the session, or after 24 hours without use |
| Network | None, or read-only downloads from npm and GitHub | The same |

## Where data is

| Data | Place | Until |
|---|---|---|
| Conversation, running tasks, record of the sandbox calls | SQLite of the `Session` | 30 days after the last use, or `sessions.keepDays` |
| List of sessions, active minutes | SQLite of the `Directory` | With the session; minutes 1 year |
| Money spent, per hour | SQLite of the `Treasury` | 1 year |
| Hashes of tokens | SQLite of `Access` | Revoked or ended |
| Skills of a release | R2 | Kept with each release |
| Files of a sandbox | Disk on your server, or snapshot at Cloudflare | With the sandbox. Cloudflare drops a snapshot 30 days after its last use |
| Logs | Cloudflare | They hold kinds of errors and numbers, nothing of a conversation |

Each conversation has its own database. No query can reach another one, and deleting it deletes the whole database. See
[storage](design.md#10-storage-indexes-and-cleanup).

## Who trusts whom

```mermaid
flowchart LR
  you["You"] -- "token per machine" --> worker["Worker and<br>its objects"]
  worker -- "functions only" --> script["Script<br>not trusted"]
  worker -- "token signed by<br>Cloudflare, minutes" --> runner["Runner"]
  runner -- "virtual machine" --> sandbox["Commands<br>hostile"]
```

- **A script** has no network, files or keys. It cannot name a function that it was not given.
- **The Worker** proves itself to the runner with a short-lived token that Cloudflare signs for this Worker and this server. There is no stored
  key. The tunnel alone gives no access.
- **A sandbox** is expected to be hostile, also as root. Everything that comes out of it is treated as data, with limits for size and time.
- **Your Cloudflare account** is the root of it all: whoever controls it can run commands in the sandboxes, but not on your server itself.

The layers around a virtual machine and what remains risky: [one virtual machine per sandbox](design.md#52-one-virtual-machine-per-sandbox),
[security](design.md#8-security), [downloads](downloads.md#what-remains).

## Change it

| To | Start at |
|---|---|
| Add a place for sandboxes | [`provider.ts`](../packages/sandbox/src/provider.ts), then [`pools.ts`](../packages/skymote/src/pools.ts) |
| Add a function for scripts | A part, see [`part.ts`](../packages/skymote/src/part.ts). The one for sandboxes is in [`tools.ts`](../packages/skymote/src/tools.ts) |
| Change what the model is told | [`prompt.ts`](../packages/skymote/src/prompt.ts), or `instructions.md` of your deployment |
| Change a limit | `LIMITS` in [`sandboxes.ts`](../packages/sandbox/src/sandboxes.ts), `SESSION_LIMITS` in [`session.ts`](../packages/skymote/src/session.ts), `Limits` in [`config.rs`](../runner/src/config.rs) |
| Deploy | `skymote apply`, see [deploy](deploy.md) |
