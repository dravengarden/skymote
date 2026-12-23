# cloud-agent: design and plan (v9.1)

> Build your own agent in the cloud. Bring any loop, any tools, any sandbox, on any host.
> Cloudflare is the first host, not the foundation.
>
> A toolkit, not a framework: take the parts you need and leave the rest.

Status: reviewed design, waiting for the owner's approval. Nothing is implemented. "Unverified" marks claims the spike must prove.

Words used here: the **brain** is a running agent session. The **host** is the platform the brain
runs on, such as Cloudflare. A **sandbox** is any place outside the brain where the agent can act: a
disposable microVM or a real computer.

## 1. Goals and principles

1. **A toolkit, not a framework.** The user's code is the program and calls our packages; we never own
   the entry point or the project layout. Each package is useful alone (section 9).
2. **Nothing by default.** A new agent has no tools, no sandbox and no built-in system prompt.
   `read`, `write` and `bash` are not part of core. Most agents are not coding agents.
3. **A small core of contracts.** Core defines interfaces and one enforced path to a sandbox.
   Everything else is an adapter that a user can replace or leave out.
4. **The host is an adapter.** Core never imports a platform API. The Cloudflare package builds on the
   Cloudflare Agents SDK and does not copy it; an own loop can also use a plain Durable Object.
5. **Many brains, many sandboxes.** One machine can serve several brains and one brain can use
   several sandboxes. Neither side has to belong to the same deployment.
6. **Security cannot be switched off.** Whoever uses the sandbox package gets its checks; adapters can
   tighten them, never bypass them. Whoever does not use it carries none of it.

Not in v1: a second production host, moving a live session between hosts, our own agent loop, a tool
library, a web UI, our own sandbox runtime, ACP over HTTP, a Rust SDK, sandbox-to-brain calls,
resumable channels, end-to-end encryption across the hub.

## 2. Architecture

```text
client ──ACP──▶ front door ──▶ session (brain: loop + user tools)
                  │              │ sandboxes.open(id, service)
             verify identity     ▼
                         enforced path: resolve → authorize → audit → open → audit
                                 │
                          SandboxProvider            one interface, any number of providers
                                 │
        ┌────────────────┬───────┴────────┬─────────────────┐
        ▼                ▼                ▼                 ▼
       E2B            runner          Cloudflare      Daytona, your own
        │                │              (later)           (later)
     E2B API          tunnel
                         │
              hub ◀── WebSocket ── connector ─▶ runner ─▶ service
```

Core sees only `SandboxProvider`. **One provider stands for one way of connecting**, not for who owns or
pays for the computer. Three questions stay separate:

| Question | Where it is answered |
|---|---|
| Who runs it, and who pays? | Provider configuration. Hosted and self-hosted E2B use the same provider with a different `domain` |
| Can it be created and destroyed? | The provider. E2B creates on first `open` and has `release`; a computer that already exists has neither |
| How is it reached? | Inside the provider: the vendor's API, or our own runner dialing out |

```ts
sandboxes: {
  box:   e2b({ template: "base" }),                             // hosted E2B
  mybox: e2b({ domain: "e2b.example.com", template: "base" }),  // self-hosted E2B
  hawk:  runner({ key: "ed25519:..." }),                        // any computer with our runner installed
}
```

The `runner` provider is for computers without a usable API of their own. It brings its own connection,
the tunnel, and its own proof of identity, the grant. The computer may be a private machine, a company
server or a rented VM. A provider for bare VMs, such as Fly Machines, can create the VM through the
vendor's API and reuse the runner's connection code, which is exported as a plain function (5.1).

Front door, session and hub run on the host. On Cloudflare they are a Worker and two kinds of Durable
Object.

## 3. Core contracts

| Contract | Responsibility | First adapters |
|---|---|---|
| `Host` | Durable state, wake-up, one live instance per id | Cloudflare; in-memory for tests |
| `AgentAdapter` | Runs a turn | own loop, Pi; later DeepSeek Harness |
| `IdentityVerifier` | Request → `Principal`, or refuse | OIDC, Cardea |
| `Policy` | May this principal do this? | static grants |
| `SandboxProvider` | Status and opening a channel | E2B, runner; later Cloudflare, Daytona |
| `Approver` | Asks a person; optional | ACP, Cardea |
| `AuditSink` | Stores audit records | host storage, OTLP (Vela) |

```ts
interface Host {                          // one per session or machine hub
  readonly id: string
  store: Store                            // small transactional key-value store
  // Inside store.transaction, writes and wakeAt(key, time | null) commit together or not at all
  onWake(handler: (key: string, time: number) => Promise<void>): void
}

interface AgentAdapter {                  // one instance per session
  prompt(input: PromptInput, ctx: TurnContext): AsyncIterable<AgentEvent>
  cancel(): Promise<void>
  resume?(ctx: TurnContext): AsyncIterable<AgentEvent>  // after a restart, if the loop supports it
}
interface TurnContext {
  sessionId: string; principal: Principal; signal: AbortSignal
  store: Store                            // the loop's own namespace
  notices?: {                             // durable messages to add before the next model request
    read(): Promise<Notice[]>             // each has a stable id
    ack(ids: string[]): Promise<void>     // after the loop has stored them
  }
}

interface IdentityVerifier {
  verify(request: Request): Promise<Principal | null>
  renew?(principal: Principal): Promise<Principal | null>  // null: no longer valid
}
interface Principal { issuer: string; id: string; expiresAt: number; claims: Record<string, unknown> }

interface Policy { decide(request: AccessRequest): Promise<Decision> }  // no side effects
// AccessRequest.action is an open string; v1 uses "session.use", "sandbox.list", "sandbox.open" and "sandbox.create"
type Decision =
  | { effect: "allow"; limits?: Limits }
  | { effect: "deny"; reason: string }
  | { effect: "ask"; prompt: string; limits?: Limits }  // a person must approve

interface Approver {                      // ACP or Cardea; optional
  request(subject: ApprovalSubject): Promise<{ id: string }>
  result(id: string): Promise<"pending" | "approved" | "denied">
}

interface SandboxProvider {
  readonly kind: string                   // "e2b", "runner", "com.example.foo"
  status(ctx: ProviderContext): Promise<SandboxStatus>
  open(ctx: OpenContext): Promise<Channel>
  stop(ctx: ProviderContext, channelId: string): Promise<void>  // see "What a provider must guarantee"
  release?(ctx: ProviderContext): Promise<void>  // destroys what it created; absent if it creates nothing
}
interface ProviderContext {
  ref: SandboxRef
  state: Store                            // the provider's durable state for this sandbox
  owner: string                           // stable unique id of this sandbox, for names and idempotency
}
interface OpenContext extends ProviderContext {  // created by core after the policy allowed it
  channelId: string; sessionId: string; principal: Principal
  service: string; limits: Limits; signal: AbortSignal
}

interface Channel {
  readable: ReadableStream<Uint8Array>    // errors, instead of ending, when the channel is lost
  writable: WritableStream<Uint8Array>    // closing it only sends end-of-input; reading continues
  closed: Promise<"ended" | "lost">       // "lost": the outcome is unknown
  close(): Promise<void>                  // ends the whole channel and its work
}

interface Sandboxes {                     // what user tools receive, already bound to the session
  list(): SandboxInfo[]                   // last known state
  refresh(): Promise<SandboxInfo[]>       // asks the providers
  open(id: string, service: string, options?: OpenOptions): Promise<Channel>
  create(from: string, info: { id: string; about: string }): Promise<SandboxInfo>  // from a pool
  release(id: string): Promise<void>      // only for sandboxes made with create
  watch(listener: (all: SandboxInfo[]) => void): () => void
}

interface AuditSink { write(record: AuditRecord): Promise<void> }  // resolves only once stored
```

`AgentAdapter` does not mention sandboxes. A user passes `Sandboxes` to their own tools, so an agent
without sandboxes never loads that code.

`notices` is how changes reach any loop, including "sandbox mac went offline". Core does not know
what a notice is about. A notice may be delivered twice if the instance stops between storing and
`ack`, so the loop skips ids it already has. A loop that needs no notices ignores them.

If a decision is `ask`, `open` fails with `approval_pending` and an approval id. Nothing waits in
memory. The approval records the principal, session, sandbox, service and limits. After approval, a
notice tells the loop, and the tool calls `open` again with `approvalId`. Core asks the policy again: a
`deny` still wins, and an `ask` is satisfied only by an approval for exactly the same request, matching
the principal by issuer and id. An approval expires after 10 minutes by default and is cancelled when
the session or principal is revoked.

A sandbox offers named **services**. Each has a protocol name such as `pi-env/1`, which only the tool
and the far end understand. Core carries bytes and never interprets them. A request-and-response API
fits too: the tool writes one request and closes the input, then reads the response.

`Limits` is a set of named values that belong to the service and its provider, such as `memory` per
channel for the runner. Core passes them on and does not compare them. A provider refuses to open if it
does not know a limit or cannot enforce it exactly as defined.

**Creating sandboxes at run time.** An entry can be a pool instead of one sandbox:

```ts
sandboxes: {
  hawk:    runner({ key: "ed25519:..." }),
  workers: pool(e2b({ template: "base" }), { max: 5 }),
}
// in a tool
await sandboxes.create("workers", { id: "test-1", about: "Runs the unit tests" })
```

`create` asks the policy, checks `max` and stores the new id in one transaction. It starts nothing; the
provider creates the real sandbox on the first `open`, as for any other entry. In v1 the policy can only
allow or deny `sandbox.create`; an `ask` counts as a deny, and approval can be required for `open`. Providers therefore need
no extra method. Ids are unique within a session, and created sandboxes belong to that session.

### 3.1 What a provider must guarantee

1. **`stop` is final.** It succeeds only when no work of that channel is running and none can still
   start, even if `open` has not returned. The provider stores the cancellation under the channel id
   before it acts.
2. **Creation can be retried.** The provider derives an idempotency key or a unique name from `owner`
   and repeats the same request. A search by metadata is not enough, because the first request may not
   have finished. If the result is unknown, it stays pending; it never creates a second one.
3. **It orders its own preparation.** Creating, starting and resuming happen inside `open`. Two
   simultaneous opens prepare the sandbox once.
4. **One channel never ends another.** A provider that cannot stop one channel's work alone allows only
   one open channel per sandbox.
5. **Work does not outlive its supervision.** A bare `spawn` of a local process fails this: after a crash
   the child may live on. A local provider needs a supervisor such as systemd.

The conformance tests check all five.

### 3.2 The enforced path

Every `open` runs these steps in order, and no adapter can skip one:

1. Check that the principal is still valid.
2. Ask the policy; fail on `deny`, stop on `ask` without a matching approval.
3. In one transaction, check that the approval is unused and not expired, use it up, store the channel
   as `opening` and write the "start" audit record. If this fails, stop.
4. Call the provider.
5. Store the result: `open`, or `refused` if the provider is certain that nothing started.
6. When the far end reports a normal end, store `ended`.

Every other way out goes through a stored `stopping` state: an unclear failure in step 4, a lost
channel, a revocation, a forced close, or a restart that finds a channel `opening` or `open`. Core then
calls the provider's `stop` and retries it with a wake-up until it succeeds. Only then does it store the
final `failed` or `lost`. A channel in `stopping` can never become `open`, so a revocation during step 4
holds. The tool is told at once and does not wait for `stop`.

A final state and its audit record are written in one transaction, and the loop gets a notice. Core
never opens the channel again by itself.

`release` also goes through a stored state and is retried. It waits until every channel of that sandbox
has reached a final state, and new opens are refused meanwhile.

Every state that needs later work (`opening`, `open`, `stopping`, releasing) is stored together with its
wake-up in one transaction. A crash can therefore not leave work that nobody looks at again.

After a restart, core first moves every `opening` or `open` channel to `stopping` and stores the
notices. Only then may a loop continue, whether core calls `resume` or the loop restarts itself, as
`PiHarness` does. The loop does not wait for `stop` to finish.

### 3.3 What a host must guarantee

A host is more than an interface. Each one must provide:

1. At most one live instance per id, so a session or hub has one writer.
2. A committed write survives a restart. A wake-up set in the same transaction commits with it.
3. `wakeAt` starts the instance again after a restart or eviction and calls `onWake`, possibly late or
   more than once. Handlers check stored state first, so a late, repeated or cancelled wake-up does no
   harm. A wake-up is never given up after a number of failures.
4. The instance can be stopped at any moment. Connections may drop; core must not rely on memory.

Receiving HTTP or WebSocket requests and reading secrets are not part of this contract. The packages
that need them, such as `acp`, take them as arguments.

On Cloudflare, `wakeAt` goes through the Agents SDK scheduler, because a Durable Object has only one
alarm and the SDK already uses it. Unverified: that the scheduler commits together with other writes
and that a job is retried without end. If not, the host package scans its own table of due work at
every start and from a recurring job.

Core is written for the weakest of these. A host that keeps its process alive gains speed, not
different behaviour. Loops keep using their own storage adapters where they have one, as Pi does; the
small `Store` is only for cloud-agent's own state.

The in-memory host restarts at random points during tests. It keeps Cloudflare assumptions out of core
before a second real host exists, a plain Node server.

### 3.4 How it stays extensible

- **New adapters need no core change.** A third party publishes a package that implements a contract
  and passes its conformance tests.
- **Optional features are separate interfaces.** Code checks for them; a missing feature is absent,
  never a method that fails.
- **Names are open strings with namespaces,** not closed enums, for `kind`, protocols and audit types.
- **The tunnel protocol has a version.** Unknown optional fields are ignored. Unknown fields marked
  critical are refused, so an old machine never ignores a new restriction.
- **Hooks can only narrow.** They may add a restriction or an audit record. They cannot turn a deny
  into an allow.

Three tests guard the abstraction. In stage 4, DeepSeek Harness, the Cloudflare sandbox and a minimal
Node host must all be added without changing core contracts.

## 4. What the agent knows about its sandboxes

```ts
interface SandboxInfo {
  id: string
  about: string                           // written by the user, shown to the agent
  isolation?: string                      // "vm", "container", "none" (a real host); absent if not known
  status: "available" | "unavailable" | "unknown"  // available: open is expected to work
  detail?: string                         // the provider's own words: "asleep", "starting", "offline"
  services: { name: string; protocol: string; needsApproval?: boolean }[]
  observedAt?: number                     // last successful check; absent before the first
}
```

```text
You have 3 sandboxes, 2 usable:
- hawk  available             real host, not isolated   NixOS dev server   [shell]
- box   available (asleep)    vm                        Disposable         [shell]
- mac   unavailable (offline) last seen 12m ago
You can create up to 5 more from: workers
```

- Shown only if a sandbox is granted. The user can replace or turn off the text.
- State is refreshed at the start of a turn and after `open` or `lost`. There is no polling while the
  agent is idle. A change is appended before the next model request; the system prompt is not
  rewritten. A loop that cannot add a message mid-turn gets it at the next turn.
- If a check fails or times out, the status is `unknown`, never the old value.
- Status is an observation. `open` checks again. An offline sandbox fails by name and another one is
  never used in its place.
- After `lost`, core never repeats work. The tool decides what to do.

## 5. Authentication and authorization

There are four separate questions. Each has its own proof, and none substitutes for another.

| Question | Answer |
|---|---|
| Who is the user? | `Principal` from the `IdentityVerifier` |
| Which machine is this? | A machine key, created on that machine (for a VM created on demand, by its provider) |
| Which brain is calling the hub? | A request signed by the brain's **issuer** key |
| May this brain open this service now? | A short-lived **grant** signed by the same issuer |

A session belongs to the principal that created it. Another principal needs a policy decision to use
it.

**How fast a revocation takes effect.** Core checks both the principal and the policy at every prompt and
every `open`. While a turn or a channel is active, a wake-up repeats both checks at least every 5
minutes (configurable) and at the principal's expiry:

- If the principal is invalid, `session.use` is denied, or either cannot be determined, core stops the
  turn, closes all channels and closes the ACP connection.
- If `sandbox.open` is now denied for one channel, core closes that channel. An `ask` does not close a
  channel that was already approved.

This is a target, not a hard limit: a wake-up can be late and a vendor's API can be down, in which case
`stop` is retried. A deployment that needs a hard limit must use a provider that enforces one at the far
end. The runner does: it ends work when the connection is lost (section 6) and at the service's `time`
limit. An adapter without `renew` can notice a revoked
identity only at expiry, and must say so.

**Agents without a user present.** Scheduled work runs as a service principal that the deployer
configures. It never reuses a user's expired identity.

### 5.1 Registering a machine

1. An administrator creates a one-time code for a named machine. It is valid for 10 minutes.
2. The connector creates an Ed25519 key on the machine and sends the public key with the code.
3. The administrator compares the key fingerprint on both sides and confirms.
4. The machine's owner adds the issuer's public key and its allowed services to `runner.toml` by hand.
   The hub never installs an issuer, so a compromised hub cannot add one.

The private key of a machine registered this way never leaves it. With Cardea, step 3 can be a Cardea approval. Cardea proves
who approved; the machine key and the grants remain cloud-agent's.

**A VM created on demand** cannot wait for a person. Reserved for a later provider, not in v1: the
provider that creates the VM also creates its machine key, puts the key and `runner.toml` into the VM
through the vendor's secret mechanism, and registers the public key with the hub in a request signed by
its issuer. It knows the fingerprint from the start and never learns it from the hub. The hub accepts
this only for names reserved for that issuer, so it cannot replace a machine registered by hand. The
brain and the VM's vendor can then act as that VM, which they control anyway.

### 5.2 Connecting

The connector always dials out over TLS. The hub sends a random nonce. The connector creates a random
128-bit connection id and signs the nonce, the hub's address, its machine key fingerprint, the
connection id and the protocol version. Only after the hub has verified this does the new connection
replace the old one, and the old connection's channels become `lost`.

This proves the machine to the hub. It grants nothing to the brain.

### 5.3 Calling the hub

A brain reaches the hub over HTTPS or WebSocket, in the same deployment or another. Each request is
signed by its issuer and bound to the hub's address, the request, a short lifetime and an id that works
once. The hub has its
own list of issuers per machine. An issuer sees status only for services it may open, and can attach to
or revoke only its own channels. A channel belongs to the connection that opened it; if that
connection ends, the hub closes the channel.

### 5.4 Opening a service: the grant

```text
act        "open" ("attach" is reserved)
iss, kid   issuer and its key id        sub   principal id
aud        machine key fingerprint      sid   session id
conn       connection id (5.2)          cid   random 128-bit channel id
service    "shell"                      limits   only tighter than the machine's own
iat, exp   at most 60 seconds apart
```

The runner checks the signature against its own trusted issuers, every field above, and that `cid` was
not used before on this connection. An unknown key in `limits` is refused. Then it applies its own
configuration. **The machine makes the final decision.**

- Format: JWS with EdDSA and a fixed `typ`. No home-made cryptography.
- The connection id is chosen by the machine, so a grant cannot be replayed on another connection.
- `iss` and `sid` are untrusted text. The runner names a session's directory by a hash of both and never
  puts them in a path.
- The machine key fingerprint comes from the brain's own configuration, never from the hub. Otherwise
  a compromised hub could obtain a grant for a different machine.
- Each issuer can have several keys at once, so keys can be rotated.
- Signing belongs to the `runner` provider, which receives a `signer` when it is created. Core and other
  providers know nothing about grants.

### 5.5 Revoking

| Revoked | Effect |
|---|---|
| Machine key | Hub closes the connection and refuses it |
| User's or session's access | The session closes all its channels, tunnel and vendor alike, and new opens are refused |
| Issuer, on the machine | Runner ends its channels, even if the cloud side is compromised |

When a connection or channel ends for any reason, the runner ends its processes. An offline machine
therefore keeps no work running for a session that may have been revoked.

### 5.6 Sandboxes reached through an API

E2B and similar services, hosted or self-hosted, are called vendors here. Their sandboxes have no
cloud-agent key and are not trusted. The same policy and audit path runs first,
then the provider uses the vendor's own credentials:

- The vendor API key stays in the host's secret store and is never sent to the sandbox.
- Each sandbox belongs to one session unless it is configured as shared. A shared sandbox must already
  exist and is named by the vendor's id; sessions only open channels in it and never create, resume or
  release it. Sharing also requires that the provider can stop one channel's work alone.
- The sandbox must not be publicly reachable. For E2B: `allowPublicTraffic: false` and its
  per-sandbox token. Secrets for outside APIs use the vendor's egress injection.
- For E2B, the retryable creation of section 3.1 uses its `idempotencyKey`. Unverified: how long a key
  stays valid, and whether a self-hosted E2B supports it.
- Closing a stream does not stop a vendor's background command. The provider stores what it needs to
  end the work, and `stop` does so. If that is impossible, it ends the sandbox, which is why such a
  sandbox has one channel at a time and cannot be shared.
- For a sandbox that belongs to one session, `release` runs when the session ends, and a scheduled
  wake-up cleans up what was missed.

### 5.7 What each party can do if compromised

| Compromised | Can | Cannot |
|---|---|---|
| Model, by prompt injection | Use granted services within their limits | List or open anything else |
| Process in a sandbox | Affect its own sandbox and anything configured as shared with it; send false output | Call the brain, read the machine key, or reach another session's unshared files |
| One machine | Lie about itself and its output | Act as another machine or brain |
| Machine hub | Drop, read or alter open channels, including typing into an open shell; keep one open until the machine's time limit; pretend to be the machine towards the brain | Open a service without a fresh issuer signature |
| Brain deployment, with its issuer key | Everything that issuer is allowed on each machine | Exceed the machine's own limits |

User tools run in the same process as the brain, so a deployment trusts its own tool code. Moving only
the signing key elsewhere would protect the key but not stop bad tool code from asking for signatures.
Real separation means moving identity, policy, signing and vendor keys together. The `signer` is
asynchronous so that this is possible later; v1 does not do it.

Traffic is encrypted in transit but visible to the host.

## 6. Tunnel

- One hub per machine holds its connection and serves all sessions. It should be deployed separately
  from agents, so an agent release does not disconnect machines.
- One WebSocket carries many channels. Data frames are binary and at most 64 KiB. Flow control counts
  bytes, with a limit per channel and one for the whole hub.
- Each direction of a channel ends separately: `eof` closes one, `end` reports that the service exited.
- The brain asks for a configured service by name. It cannot name a program.
- Frames: `challenge`, `auth`, `welcome`, `services`, `open`, `accept`, `refuse`, `data`, `eof`,
  `credit`, `end`, `close` (with a reason), `ping`, `pong`. `services` lists what each issuer may open and is sent
  again when the configuration changes.
- The connector sends `ping` and closes the connection if nothing arrives for 60 seconds. The runner then
  ends all its channels. The hub does the same in the other direction and marks the machine offline.
- On Cloudflare the hub may hibernate while its sockets stay connected. It restores its channel table
  from the store and the channels continue. If any socket was dropped, the channels that used it are
  `lost`. That is the only difference between the two cases.

A release or crash of the hub, the session or the connector ends its open channels. On Cloudflare,
releasing an agent restarts its sessions, so **a long command does not survive a release of its own agent in v1**.
`attach` is reserved in the grant so that a later version can add resumable channels, with a new grant
for every attach, without breaking the protocol.

## 7. Runner: limits on a private machine

The connector only connects. The runner starts each service inside the limits its owner configured.

```toml
# /etc/cloud-agent/runner.toml, writable only by the machine's owner
[issuer.my-agents]
keys     = { "2026-12" = "ed25519:..." }
services = ["shell"]

[service.shell]
protocol = "pi-env/1"
command  = ["cloud-agent-pi-env"]     # small launcher, see below
user     = "cloud-agent"              # dedicated user without sudo
scope    = "session"                  # own work directory and processes; or "shared"
fs       = { read = ["/nix/store", "/run/current-system"], work = "/srv/agent/work" }
limits   = { cpu = "200%", memory = "4G", tasks = 256, time = "30m" }   # per channel
total    = { cpu = "400%", memory = "8G", tasks = 512, channels = 4 }  # all channels together
network  = { mode = "none" }          # none | proxy (named domains) | host

[audit]
sink     = "otlp"
endpoint = "unix:/run/vela/otlp.sock" # not reachable by services
required = true
```

- The machine decides. A grant may tighten these limits, never widen them.
- All channels of a service run in one systemd slice that enforces `total`, so opening many channels
  cannot exceed it. Both `limits` and `total` are required.
- With `scope = "session"`, each issuer and session gets its own directory below `work`, and no other
  session's directory is visible. `shared` must be chosen explicitly.
- No service exists until configured. Reads, writes and network are denied unless listed.
- If a limit cannot be enforced, the service does not start. The runner checks the effect and does
  not trust the setting. On Hawk, `IPAddressDeny=any` in a systemd user unit had no effect and gave no
  error.
- `pi-env serve` needs a token chosen by its client. The launcher reads it from the start of the channel
  and starts `pi-env`, so the tunnel still carries only bytes.
- Each service's systemd unit is bound to the runner. If the runner stops or is killed, systemd ends the
  whole cgroup.
- Services can reach neither the connector's key nor the audit endpoint. The runner refuses a
  configuration that would allow either.

| Limit | Existing tool |
|---|---|
| Files, processes, network | bubblewrap, called directly with an empty root and only the listed paths |
| Allowed domains (`proxy`) | A proxy outside the sandbox; `srt-proxy` from `sandbox-runtime` is the first candidate |
| CPU, memory, tasks, time | systemd transient units in one slice per service (cgroup v2) |
| Identity | dedicated Linux user |

`sandbox-runtime` as a whole is not used on Linux: it allows all reads unless denied, and reversing
that could expose a path nobody listed. It remains a candidate for macOS. v1 supports Linux only.

These limits share the host's kernel. The agent still sees `isolation: none`. Untrusted code belongs
in a microVM.

## 8. Audit

| Recorded by | Records |
|---|---|
| Brain side | principal, session, sandbox, service, decision, start, end, result |
| Runner | the same channel id, issuer, applied limits, exit, limit hits, refused starts |
| Service, optional | its own actions, such as each command |

- `cid` joins both sides. The OTLP sink works with Vela and any OpenTelemetry backend.
- The brain side always stores its own records first; exporting them is separate and retried.
- Commands and output are off by default because they can contain secrets.
- With `required = true`, a service does not start if its record cannot be stored.
- The service's user cannot change the records.

## 9. Packages

| Package | Contents |
|---|---|
| `@cloud-agent/core` | Contracts for host, loop, identity, policy and audit |
| `@cloud-agent/sandbox` | Sandbox contracts, enforced path, `Sandboxes`, what the agent is told |
| `@cloud-agent/acp` | ACP server over WebSocket |
| `@cloud-agent/host-cloudflare` | Durable Objects, `Lifecycle.use()` capabilities, Pi through `PiHarness` |
| `@cloud-agent/sandbox-e2b` | E2B provider |
| `@cloud-agent/sandbox-runner` | Computers with our runner: tunnel, grants, hub logic without platform code |
| `@cloud-agent/auth-oidc`, `@cloud-agent/auth-cardea` | Identity adapters |
| `@cloud-agent/testing` | In-memory host and conformance tests |
| `cloud-agent-connector` | Connector and runner program for Linux |

Platform APIs are allowed only in packages named after that platform, such as `host-cloudflare` and a
later `sandbox-cloudflare`. A lint rule checks this for all others.

### 9.1 Using one part alone

| You want | You take | You do not need |
|---|---|---|
| ACP for an existing agent | `acp`, and an `AgentAdapter` around your loop | sandboxes, our host package |
| Sandboxes in an existing agent | `sandbox` and one provider | ACP, `AgentAdapter` |
| A private machine only | `sandbox`, `sandbox-runner` and the connector | E2B, ACP |
| Cardea sign-in only | `auth-cardea` | everything else |

Rules that keep this true:

- A package depends only on `core` contracts. The exceptions are providers, which also use `sandbox`.
- A package takes the small things it needs, such as a `Store` and `wakeAt`, as arguments. It never
  looks for a global or a base class. If you have no `Host`, you pass a `Store` with `wakeAt` and call
  the package's `handleWake(key, time)` when a wake-up is due.
- Each package has an example that uses it alone, and CI builds and runs it.
- Packages have their own versions. Convenience presets may combine them but contain no logic.

### 9.2 Matrix

Matrix is written in Rust. It uses the toolkit's protocols and Rust crates; it is not a `Host` for the
TypeScript packages:

| Matrix wants | It takes |
|---|---|
| To run agents built with this toolkit | ACP, as a client |
| To offer its machines to such agents | The connector, or a provider for Matrix machines |
| To use sandboxes itself | The Rust crates behind the connector: protocol, grants, runner |

The tunnel protocol and grant format are written down independently of TypeScript, with test vectors
that both languages must pass. No package contains Matrix-specific code.

## 10. Plan

| Stage | Work | Done when |
|---|---|---|
| 0. Feasibility | Throwaway tests: E2B SDK in Workers, binary-safe channels and repeated creation with one key; wake-ups that commit with writes; `pi-env` client in Workers; bubblewrap with systemd around a long interactive service, including a read outside the listed paths; `srt-proxy` for allowed domains | Each works, or the plan names the replacement |
| 1. Minimal agent | Contracts, in-memory and Cloudflare hosts, identity, ACP; own loop and Pi; no sandbox | A support agent with one custom tool passes the same tests on both hosts; its bundle has no sandbox code; ACP also works alone around a loop in plain Node |
| 2. Sandboxes | Enforced path, E2B, what the agent is told | The stage 2 tests below pass |
| 3. Runner | Registration, hub, grants, connector, runner, audit | The tests below pass on Hawk |
| 4. Second adapters | DeepSeek Harness, Cloudflare sandbox, minimal Node host | Added without changing core contracts |

Stage 2 tests: the agent names and uses two sandboxes; an ungranted one is neither listed nor openable;
two simultaneous opens create one sandbox; a tool creates
several from a pool, never more than `max`, and they are released with the session; `stop` during an
unfinished `open` leaves nothing running; a crash at every step of creation leaves no lost or extra
sandbox; after a restart, a lost stream or an unclear failure the command is stopped; removing a grant from the
policy ends a running channel; an approval works once, even for two simultaneous opens, and only for its
own request.

Stage 3 tests: a forged, expired, replayed or wrong-machine grant is refused; a deploy during a
command ends in a result or `lost` and never a second run; a read or write outside the listed
paths, a direct network request and a memory overrun fail; one session cannot see another's files; one
issuer cannot see or close another's channels; with
wake-ups on time, revoking ends open channels within the target; with wake-ups held back, the runner still
ends work at its own `time` limit and after a lost connection; killing the runner or silently cutting the network leaves no process; many parallel
channels stay within `total`; a hostile session id cannot leave its directory; a hub that names another machine gets no usable
grant; Vela shows each channel with its principal.

Creating a user on Hawk and registering an app in Cardea are access changes and need separate
approval.

## 11. Decisions

| Question | Decision for v1 | Why |
|---|---|---|
| Separate issuer service? | No | Moving only the key does not stop bad tool code (5.7) |
| Keep work running after a disconnect? | No | Simple and safe to revoke; `attach` is reserved for later |
| Language of connector and runner? | Rust | One static program, no Node on the machine, reusable by Matrix |
