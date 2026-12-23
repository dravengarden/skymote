# Stage 2: results

2026-12-23. The runner, its virtual machines and the connection to Cloudflare are built and tested. **Nothing is active on
Hawk yet**: the live tests used the runner inside a disposable virtual machine there, with a temporary Worker and tunnel
that are deleted again. The deployed Workers still have only the toy sandbox of stage 1.

| Done when | Shown by |
|---|---|
| A script runs tests in 5 sandboxes at once | Live with DeepSeek: 28 s in all, and it found the one planted bug |
| A restart of the session keeps a command and its result | Live: a new release and 25 s without network during a command. It ran once and gave its result |
| Killing the runner leaves no process | VM test. The command is then `lost` and does not run again |
| Cutting the network leaves no process | Live: none after 183 s, which is 120 s until the command is stopped and 60 s until the machine ends |
| A wrong or missing token is refused | VM test: 19 kinds of bad token |
| Reads outside the listed paths, the local network and a memory overrun fail | VM test, from inside a sandbox and from a Firecracker and a `cloudflared` replaced by a hostile program. The same program finds its way in where nothing is confined, so the test can fail |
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

Every one of these attacks is now part of the VM test. Not changed:

- `cloudflared` can connect to port 7844 on loopback too, because Landlock knows ports but not addresses. Nothing listens there.
- A program on the same machine can keep the runner busy with connections. It gets no access.
- The report that a failed key download replaces good keys was wrong: NixOS scripts stop at the first error.

## Not shown

- The last fixes ran only in the VM test. `cloudflared` starts under its new rules, but has not yet reached Cloudflare with them.
- The key download ran live, not in the VM test, which uses its own keys.
- A real escape from Firecracker. The tests put a hostile program in its place.
