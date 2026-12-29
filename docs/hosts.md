# Hosts

A host is a service with users of its own, such as Matrix, that lets them use Skymote and decides how much each may spend. List its
public key under `access.hosts`. It then signs a JWT (Ed25519, `alg` `EdDSA`) for each of its sessions:

| Claim | Meaning |
|---|---|
| `iss`, `aud` | Name of the host, and the origin of this Skymote |
| `sub` | One of the host's `users` |
| `sid` | The host's session, 1 to 64 letters, digits, `_` or `-`. The token reaches the conversations of this one only |
| `rev` | A number from 1, higher whenever `spend` changes. A lower one than before changes nothing |
| `spend` | What this `sid` may cost in total since it began, in millionths of a dollar |
| `iat`, `exp` | At most 15 minutes apart |

- `wss://<address>/acp` works as for a machine, until `exp`. The request `_skymote/authorize` with a newer `token` for the same `sid` extends it. A
  running agent goes on without any connection.
- `POST /host/session` applies the token and returns `{ rev, spend, used, reserved }`. `DELETE` also deletes the conversations of the `sid`. What
  they have cost stays recorded, and can still rise a little while the last request ends.
- `reserved` belongs to requests that run, or whose cost never became known. It counts like `used`. Before each request the highest possible cost is
  reserved, about $0.04 at $1.20 per million output tokens. **With less than that left in `spend`, every prompt is refused.**
- `usage_update` has the cost of the conversation, and the figures of the `sid` in `_meta["skymote/spending"]`. Several conversations can tell them in any
  order: the highest `rev`, and in it the highest `used`, is the newest. If money is missing, `_meta["skymote/budget"]`
  is `{ "scope": "session" }`, or `"deployment"` if the host cannot help.
- Updates carry `_meta["skymote/entry"]`. After an interruption, `session/resume` with `replayFrom: { "type": "_skymote/after", "entry": <last> }` tells
  what came later. It begins at the prompt before that entry, so some updates come again, with the same ids.

## Read-only tools from a host

A deployment can let a host offer functions to scripts. Add this top-level setting to `skymote.jsonc` for a host already in
`access.hosts`. Any change needs `--allow-access-change`.

```json
"hostTools": { "books": { "from": ["build-host"], "about": "Find books and loans." } }
```

Only these hosts see `session.mcp.acp`. In `session/new` or `session/resume` they may give
`mcpServers: [{ "type": "acp", "name": "books", "serverId": "library" }]` and must answer requests on the same socket
while opening the session. Each tool needs `annotations.readOnlyHint: true`. Only allow a host you trust to honor that
promise and to receive script arguments. For a tool named `find`, a script calls `tools.books__find({...})`.
To continue without the tools, resume with no servers. Machine tokens cannot supply tools.
