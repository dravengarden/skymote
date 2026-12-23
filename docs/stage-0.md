# Stage 0: test results

2026-12-23. Agents SDK 0.38.1, Pi 1.11, DeepSeek V4.1 Flash on Workers AI, Hawk as the machine. Test code: `spike/`.
All temporary Workers, the tunnel, the VPC service and the programs on Hawk are deleted.

**Result: the design works. Go on to stage 1.** One weak point: the connection to Hawk is slow (see below).

| # | Test | Result |
|---|---|---|
| 1 | DeepSeek with one tool, 20 tasks, about 100 functions, 2 skills | Pass. 58 of 60 runs correct |
| 2 | Restart and script failure | Pass. No finished call ran again |
| 3 | Hostile scripts | Pass. Each ended alone; the session kept answering |
| 4 | Quota across a restart | Pass. Call 101 refused, never more than 10 at once |
| 5 | Durable Object to Hawk with an identity token | Pass, but slow |
| 6 | 5-minute command, 2 session restarts | Pass. Started exactly once |
| 7 | bubblewrap and systemd with a real `npm test` | Pass, except a disk limit, which was not tested |
| 8 | Cost and sleep | Pass |

## Details

**1. DeepSeek.** Three rounds of the same 20 tasks. The checker passed 57 of 60. One of the three failures was a mistake
in the checker (a correct "I couldn't send the SMS"). The other two were real: the model named a sandbox `gitrepo`
instead of `repo`. One more line in the prompt fixed that in 8 of 8 further runs. Every model request offered only
`codemode`. The first request has about 1,400 input tokens. A task took 2 to 7 model requests and cost about $0.0012.

**2. Restart.** A 20-call script continued at call 13. 60 parallel calls survived three restarts, and only the 10 that
were running were asked for again. If a client reconnects, work resumes at once. If nobody does, the SDK's 30-second
alarm resumes it (measured: 27 s). When the script's object died, the script ended with an error that lists what had
already run.

**3. Hostile scripts.** An endless loop ended after 9 to 11 s, and the session answered as fast as without it (median
0.24 s). A memory overrun ended in 0.4 s. A 900,000-character output was cut to about 40,000 characters, also when the
script asked for 500,000 tokens.

**5. Connection.** The runner refused a missing token, a wrong Worker id and a wrong audience. Requests held for 25 s came
back. A small request takes about 0.5 s. A few fail with `handshake timeout` after 5 s; one series of about 40 had
roughly half fail, and after `cloudflared` was restarted 157 of 160 worked. 256 KiB took 1.4 to 8.6 s, and 1 MiB often did
not finish in 40 s. Connecting to Cloudflare's addresses directly instead of through the usual route made no clear difference.

**7. Isolation.** `npm install` and `vitest` ran with only `registry.npmjs.org` reachable. Other domains, direct
addresses, the local network and the host's files were not reachable. Limits on memory, processes, time and output, and
the shared memory limit of all sandboxes, all took effect.

**8. Cost.** From Cloudflare's own analytics, average per task over 20 tasks:

| | Per task | Included per month is enough for |
|---|---|---|
| Duration, both objects | 1.7 GB-s | about 230,000 tasks |
| Rows written | 930 | about 53,000 tasks |
| Database | about 190 KB per session | about 26,000 sessions |

A 5-minute command costs 72 GB-s, because both objects stay awake. A session with a connected client slept after at most
30 s and stayed asleep. Deleting a session left no data and no alarm.

## What changed in the design

1. **Function names are flat.** Pi offers `tools.sandbox_exec`, not `tools.sandbox.exec`.
2. **Every function must react to an abort.** Otherwise a script that ran out of time ends, but the run waits for the
   call: 61 s instead of 4 s.
3. **Clear every timer.** A forgotten 40 s timeout kept the session awake and billed: 4.1 instead of 1.3 GB-s per task.
4. **Start and wait in one request,** retry lost connections, compress answers, and return at most 64 KiB per command.
5. **The sandbox needs a small `/etc`** (`hosts`, `passwd`, `group`, `nsswitch.conf`); without it `localhost` does not resolve.
6. **Say why a command was stopped** (memory, time, output). An exit code alone tells the model nothing.

## Not tested

- A disk limit per sandbox. A plain directory has none, so stage 2 needs a file system quota.
- A dedicated user without sudo. The test ran as `draven` inside bubblewrap.
- A restart of the runner during a command, long conversations with compaction, and Pi's park mechanism.
