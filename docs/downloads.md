# Downloads in sandboxes: proposal

Status: proposed on 2026-12-24, not approved and not built. Today a sandbox has no network (see `design.md`, section 5.2).

**Goal.** `npm install` and `git clone` of public repositories work in a sandbox. Nothing else becomes reachable, and a
hostile program still cannot send data to anybody who would receive it.

## Decision

A sandbox gets no network and no general proxy. It gets a **read-only gateway** with two fixed services:

| In the sandbox | What the gateway does |
|---|---|
| `GET /npm/<package>` and `/npm/<package>/-/<file>.tgz` | The same request to `registry.npmjs.org` |
| `GET /github/<owner>/<repo>.git/info/refs?service=git-upload-pack`, `POST .../git-upload-pack` | The same request to `github.com`: clone and fetch |
| Anything else, such as `git push` or `npm publish` | 403 with an explanation |

Commands need no change. The image sets npm's registry, and git's `insteadOf` for `https://github.com/`,
`git@github.com:` and `ssh://git@github.com/`.

### Why not a proxy for named domains

This was the first idea. Such a proxy sees only the name in an encrypted connection, not the request. A hostile program could
bring its own GitHub or npm token and push the sandbox's files into its own account. The gateway makes the encrypted
connection itself, so it knows method and path. It never forwards `Authorization` or cookies. No certificate has to be
installed in the sandbox.

## Path of a request

```text
npm, git ─▶ 127.0.0.1 in the VM ─▶ init ─▶ vsock ─▶ runner ─▶ Unix socket ─▶ skymote-fetch ─▶ registry.npmjs.org
                                                    no network    copies bytes only  own user, HTTPS   github.com
```

- **Firecracker keeps its rules.** Its seccomp filter forbids it to connect to anything, so the guest cannot open a
  connection to the host. The runner connects to the guest, as today, and leaves a few connections waiting for use.
- **The runner keeps its rules.** No network, and it does not read HTTP. It says which sandbox a connection belongs to, and
  enforces the limits on bytes and connections.
- **`skymote-fetch` is a new program** and the only one that reads hostile HTTP. It is written in Rust. It has its own user, no
  capabilities, no secrets and no files of the host.

## Rules of `skymote-fetch`

- The two host names are constants. A request cannot name a host, port or address. TLS certificates are always checked.
- Paths must match a strict pattern: no `..`, no other encoding than `%2f` in a scoped name, no query except git's own, and
  no npm service paths (`/-/...`).
- It builds the request to the outside anew, with fixed `Host` and `User-Agent`. Only `Accept`, `Accept-Encoding`, `Content-Type`,
  `Content-Encoding` and `Git-Protocol` are copied, limited in length.
- Redirects are not followed and not passed on.
- systemd allows it only the addresses it needs: on Hawk `127.0.0.53` for names and `198.18.0.0/15`, the range in which Hawk's
  transparent proxy presents outside hosts. The local network, Stormbird and other services on Hawk stay blocked even if the program is
  taken over. Landlock allows only ports 53 and 443, and only TCP.

| Limit | Default |
|---|---|
| Connections per sandbox | 16 |
| Received per sandbox | 2 GiB |
| Sent per sandbox | 32 MiB |
| One request body | 1 MiB |
| One response | 1 GiB, and 60 s without data ends it |

Host, path, status and bytes of each request go to the journal. The owner can turn the gateway off in the NixOS configuration;
it is **off by default** and then no path to the outside exists.

## What remains

- **npm and GitHub see the requests.** Data can be hidden in the name of a package or repository. Only npm and GitHub get it, but
  an attacker could read very little back through public download counts.
- **A bug in `skymote-fetch`** gives an attacker that process: it can then reach any public address on port 443 for
  which it can get a name. It would still have no files, no secrets and no way into the local network.
- **Bad packages.** They run in the sandbox, which we already treat as hostile. But an agent can carry their output or files
  elsewhere, as it can today.
- **More for the host to do:** one more service, and traffic through Hawk's connection.

## Not included

- Private repositories. They need a key, and any code in the sandbox could use what the key opens. That is a separate decision.
- PyPI, crates.io, Go, Debian packages. Each needs its own rules. PyPI would be next.
- Install scripts that download from other hosts, such as browsers for Playwright. Native modules can be compiled if the
  image tells npm where Node's headers are.
- Releases, raw files and LFS objects from GitHub.
- A cache. It would be shared between sandboxes, so it needs its own thought.

## Tried

With a throwaway gateway of 25 lines on Hawk, outside a sandbox:

| Test | Result |
|---|---|
| `npm install` of express, typescript, esbuild and @types/node | 71 packages in 17 s |
| The lock file | Contains only `registry.npmjs.org`, so it can be used elsewhere |
| `npm ci` with an existing lock file and an empty cache | Works, 12 s |
| `git clone` over `https://` and with a `git@github.com:` address | Works, 1.6 s for both |
| `git push` | 403 with our explanation |
| A private repository | Fails: GitHub asks for a login, and we have none |
| Bytes | 42.5 MB received; 1.6 KB of request bodies sent |

## Work

1. `skymote-fetch` with unit tests for paths, headers and limits.
2. The way through the runner and the init program; settings for npm and git in the image.
3. NixOS module and VM test. From inside a sandbox: npm and git work against a local copy of both services; push, publish, other
   hosts, `..`, loopback, the local network and a request that never ends fail. The same from a `skymote-fetch` replaced by a
   hostile program.
4. A separate security review, as for stage 2.
5. Activation on Hawk, then live tests, also of the way back: off means no path.
