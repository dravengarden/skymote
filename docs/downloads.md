# Downloads in sandboxes

Status: built and tested in a virtual machine on 2026-12-24, not yet active on Hawk. The first version of this design was
reviewed twice: security by Claude Opus, function and reliability by Astra 6.3 Max. Both asked for changes, which are made.

**Goal.** `npm install` and `git clone` of public repositories work in a sandbox. Nothing else becomes reachable. Files cannot
be uploaded anywhere. A slow hidden channel remains (see "What remains"), so **a sandbox with downloads must not hold secrets.**

## Decision

A sandbox gets no network and no general proxy. It gets a **read-only gateway** with two services, each on its own port of
the sandbox's loopback address:

| Service | Allowed | Sent to |
|---|---|---|
| npm | `GET /<package>` and `GET /<package>/-/<file>.tgz` | `registry.npmjs.org` |
| git | `GET /<owner>/<repo>[.git]/info/refs?service=git-upload-pack` and `POST .../git-upload-pack`, which is clone and fetch | `github.com` |

Everything else, such as `git push`, `npm publish` or npm's service paths (`/-/...`), gets 403, which clients do not retry.

Commands need no change. The init program sets npm's registry in the environment, and the image has git's `insteadOf` for
`https://github.com/`, `git@github.com:` and `ssh://git@github.com/`.

**Why not a proxy for named domains?** It sees only the name in an encrypted connection, not the request. A hostile program could
bring its own GitHub token and push the sandbox's files into its own account. The gateway makes the encrypted connection
itself, so it knows method and path. It never forwards `Authorization` or cookies.

## Path of a connection

```text
npm, git ─▶ loopback in the VM ─▶ init ─▶ vsock ─▶ runner ─▶ skymote-fetch@ ─▶ outlet npm ─▶ registry.npmjs.org:443
                                               no network     no network      └▶ outlet git ─▶ github.com:443
                                               copies bytes   HTTP and TLS       copy bytes, fixed address
```

Everything after the runner is connected by Unix sockets that systemd owns, so their paths survive restarts.

- **Firecracker keeps its rules.** It may not connect to anything, so the guest cannot open a connection to the host. The
  runner opens 16 connections to a second vsock port of the guest. When a program in the guest connects, init
  pairs it with a waiting one and sends one byte that names the service. Only then does the runner connect to `skymote-fetch`.
- **The runner keeps its rules.** No network, and it does not read HTTP. It counts bytes and owns the lifetime.
- **`skymote-fetch@`** is a new Rust program and the only one that reads hostile HTTP. systemd starts **one process per connection**, so
  one sandbox cannot use it to reach another. Each process sees no other one. It has its own user, no network, no secrets and no files of the host.
- **An outlet** is systemd's own `systemd-socket-proxyd` with one fixed address. It never reads what it copies.

A taken-over `skymote-fetch` can therefore reach npm and GitHub and nothing else. v1 gave it a filtered network. That was
wrong: Hawk's web server listens on every loopback address, and Matrix and Fleet answered on `127.0.0.53:443`, which the
filter had to allow. Hawk's transparent proxy could also have led it into the local network.

## Rules

**Requests.** Paths must match a strict pattern: no `..`, no encoding except `%2f` in a scoped name, no query except git's own. A request with both
`Transfer-Encoding` and `Content-Length` is refused. The body is read completely, at most 1 MiB as sent (gzip is not unpacked), and gets a new
length. The request to the outside is built anew with a fixed `Host` and `User-Agent`; only `Accept`, `Accept-Encoding`,
`Content-Type`, `Content-Encoding` and `Git-Protocol` are copied, limited in length. Certificates are always checked.

**Answers.** Status, `Content-Type`, `Content-Encoding`, `ETag` and the unchanged body are passed on. An answer that breaks off is never
ended as if it were complete. Redirects are not followed. One kind is passed on: from git's first request to the same request for
another repository on `github.com`, as after a rename. Its address is rewritten to the gateway.

**Connections.** They are used for several requests, one after the other. A new connection for each request took 80 s instead
of 17 s for the same small project. HTTP decides where a message ends, because Firecracker's vsock cannot close
one direction only. When the guest's side ends, all is closed; when the other side ends, the rest is delivered first.

**npm's own limit.** npm looks up as many packages at once as there are processors, minus one: here one after the other. Express with 300
packages was not installed after 240 s. The same slowness appears on Hawk without the gateway if npm sees two processors (132 instead of
68 s). The sandbox's image changes two lines of npm, so that it looks up 12 at once.

**Lifetime.** Connections are served only while a command runs in the sandbox, and are closed when its last command ends, is stopped or
times out. They belong to one start of the virtual machine. They never count as use, so they do not keep it alive. The runner
opens each of the 16 again at most once a second, and after a growing pause if the guest closes it unused.

| Limit | Default | Enforced by |
|---|---|---|
| Connections per sandbox | 16 of its own; more wait | runner |
| Connections on the machine | 160, twice what 5 sandboxes can use | systemd |
| Received per sandbox, over its whole life | 2 GiB | runner |
| Sent per sandbox, over its whole life | 8 MiB, headers included | runner |
| Received on the machine per day | 20 GiB | runner |
| One answer | 1 GiB | `skymote-fetch` |
| Time without data; one request from first to last byte | 60 s; 5 min | `skymote-fetch` |
| Life and memory of one process | 10 min, 64 MiB | systemd |

The byte limits are rough on purpose. The runner writes its counters to disk every 16 MiB and when the last command ends, so a
crash can forget that much. A new sandbox starts from zero; the limit per day bounds that. When a limit is reached, the
connection is closed, and new requests get 403 with the reason.

The two outlets are outside of `skymote.slice` and have limits of their own (one core, 128 MiB, 32 threads). Hawk sends connections through
its proxy only from `system.slice` and `user.slice`. In `skymote.slice` they reached nothing, which the first live test found and the VM test cannot.

Service, path, status and bytes go to the journal. The gateway is **off by default** in the NixOS module, and then none
of its units and sockets exist.

## What remains

- **A slow hidden channel.** npm publishes download counts for each version, and GitHub shows owners how often a repository was cloned. A
  hostile program can download chosen versions of its author's package to spell out data. That is enough for a key, not for a
  repository. No limit that still allows `npm install` prevents this.
- **A bug in `skymote-fetch`** would let a program write to npm and GitHub with a token it brings along: a fast way out for the
  sandbox's files. It gives no way to Hawk, the local network or other sandboxes.
- **Bad packages** run in the sandbox, which we already treat as hostile.

## Not included

- Private repositories. Any code in the sandbox could use what their key opens. That is a separate decision.
- npm packages from other registries (`@scope:registry`) and npm dependencies that point to GitHub: npm fetches those from `codeload.github.com`.
- PyPI, crates.io, Go, Debian packages. Each needs its own rules. PyPI would be next.
- Install scripts that download from other hosts, such as browsers for Playwright. Releases, raw files and LFS objects.
- Repositories larger than 1 GiB in one answer.
- A cache. The mirror that already runs on Hawk must not be used: it passes publish and login on to npm.

## Tried

With a throwaway gateway on Hawk, outside a sandbox and without the runner:

| Test | Result |
|---|---|
| `npm install`, 71 packages, connections reused | 17 s, 42.5 MB |
| The same plus `npm` itself, a new connection for each request | 80 s |
| `npm install`, 1,356 packages, a new connection for each request | 6 min, all requests allowed by the pattern |
| `npm ci` with a lock file, also without `resolved` in it | Works |
| The lock file | Contains only `registry.npmjs.org`, so it can be used elsewhere |
| `git clone` with `https://`, `git@` and `ssh://` addresses, with and without `.git` | Works |
| `git push`, a private repository | Refused by us; refused by GitHub |

The real `skymote-fetch`, still outside a sandbox: 72 packages in 36 s, and all of `git/git` (331 MB) in 36 s.

The VM test (`nix/tests.nix`) covers the rest with local copies of npm and GitHub. It found one mistake: `skymote-fetch` could write
to a `/tmp` on the host's disk. It can write no file now. Not covered: the limits on time (60 s, 5 min, 10 min), 1 GiB per answer and,
except by a unit test, the limit per day.

## Live

2026-12-24, asked for by the agent, in a sandbox on Hawk:

| Test | Result |
|---|---|
| `git clone` of Express and `sindresorhus/is` | 3 to 12 s |
| `npm install` in Express, 750 downloads | 93 s; not finished after 240 s before npm's limit was changed |
| `npm test` in Express | 1,290 tests passed |
| `npm install typescript vite react`; then `npm ci` with an empty cache | 25 s; 3 s |
| `git push`, a private repository, `https://example.com` | Refused by us; refused by GitHub; no such name |

The first live test failed: the outlets could not use Hawk's proxy.

The code had a security review by Claude Opus. It found no way for a forbidden request or a token to get out, but two ways in which one sandbox
could use up the connections of all, and four smaller faults. They are fixed and tested. Nobody has reviewed the fixes, nor the two
changes made after the live tests.
