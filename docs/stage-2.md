# Stage 2: results

2026-12-23. The runner is active on Hawk, and the Worker `skymote` uses it through the tunnel and Workers VPC service
`skymote-hawk`. Hawk's part is in Columbus, `services/skymote`. "Live" below means this setup, unless noted.

| Done when | Shown by |
|---|---|
| A script runs tests in 5 sandboxes at once | Live with DeepSeek: 2.2 s for the script, 21 s with the model, and it found the one planted bug |
| A restart of the session keeps a command and its result | Live: 25 s without network during a command. It ran once and gave its result. The same with a new release in the middle, in a virtual machine on Hawk before activation |
| Killing the runner leaves no process | Live and VM test. The command is then `lost` and does not run again, and the sandbox still works |
| Cutting the network leaves no process | Live: none after 184 s, which is 120 s until the command is stopped and 60 s until the machine ends |
| A wrong or missing token is refused | VM test: 19 kinds of bad token. On Hawk: 401 without one and with two false ones |
| Reads outside the listed paths, the local network and a memory overrun fail | VM test, from inside a sandbox and from a Firecracker and a `cloudflared` replaced by a hostile program. The same program finds its way in where nothing is confined, so the test can fail. Live: a sandbox reached neither Hawk, nor its networks, nor the internet, and was stopped at its memory limit |
| A separate security review | See below |

`npm run check` and `nix build .#checks.x86_64-linux.machine` repeat everything except the live tests.

## Speed

The same script from a Durable Object, before and after moving to one connection (design, section 5.1):

| | Before | After |
|---|---|---|
| Create a sandbox | 0.8 to 1.4 s | about 0.65 s |
| 10 calls in a row | 6.3 to 7.6 s | 4.2 to 4.5 s |
| 10 calls at once | 1.0 to 1.5 s | 0.44 to 0.76 s |
| Write 200 KB of text | 3.4 to 8.0 s | about 0.46 s |
| The same content to 4 sandboxes | 6.4 to 12.5 s | about 0.48 s |

What is left is the round trip of 0.24 to 0.36 s. Part of it is the proxy through which Hawk reaches Cloudflare.

## Reviews

Two reviewers from other companies read the code. Neither ran it. We checked each finding ourselves.

1. **Correctness** (GPT Astra 6.3). It left out isolation and access control. Fixed: 13 cases of stopping, repeating and
   reconnecting, for example a write that was repeated after newer content; and four tests that could not fail.
2. **Isolation and access control** (Gemini Neon). It found sign-in and the separation of sessions sound. Fixed:
   - A Firecracker that was taken over could reach the socket of another running sandbox. It can no longer connect to anything.
   - It could fill the host's `/run`. It can no longer write there.
   - UDP to loopback was open to `cloudflared` and the runner. The runner now has no network, `cloudflared` only plain TCP.
   - While checking this we found that MPTCP gets around Landlock's rules for ports. It is closed too.
   - Results of commands could fill the disk, and commands without number could wait. Both have limits.
   - The tunnel's token could have been copied into the Nix store by a mistake in the configuration.

The attacks on sockets, `/run`, UDP and MPTCP are now part of the VM test. The limits on stored results and waiting
commands have no test of their own. Nobody has reviewed the fixes for the second review. Not changed:

- `cloudflared` can connect to port 7844 on loopback too, because Landlock knows ports but not addresses. Nothing listens there.
- A program on the same machine can keep the runner busy with connections. It gets no access.
- The report that a failed key download replaces good keys was wrong: NixOS scripts stop at the first error.

## Seen live

- The virtual machine's process has no capabilities, its own network namespace with only `lo`, and besides `/dev/kvm` has
  open only the system image and its own disk.
- `cloudflared` works under its last rules: 4 connections over HTTP/2. Its attempts to use UDP fail, as intended.
- While Hawk is cut off, a waiting command fails after about 2 minutes with "The machine is not reachable".
- Deleting a session removes its sandboxes from Hawk.

## Not shown

- A request from another Worker of the same account. The VM test refuses a token with another subject.
- A real escape from Firecracker. The tests put a hostile program in its place.
- Cost and behaviour over days.
