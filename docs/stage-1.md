# Stage 1: results

2026-12-23. The harness is deployed as the Workers `skymote` and `skymote-script`, with skills in the R2 bucket
`skymote-skills`. Its only sandbox is a toy in memory. Nothing runs on Hawk except the `skymote` command.

| Done when | Shown by |
|---|---|
| An agent finishes a task with a skill | Live with DeepSeek: it followed a skill from R2. Files bundled with a skill were not tried live |
| Each quota that needs no real sandbox stops a hostile script while the session still answers | Local Workers: CPU, memory, script time, output, `store()`, 100 calls, pool size, command time, tool rounds, active time. Unit test: 10 calls at once. Live: an endless loop |
| A crash at each step of deletion leaves nothing behind | Local Workers: crash after the mark, while sandboxes are destroyed, and before the row is removed. Each time no table and no alarm is left |
| No statement of ours scans a full table | Unit tests check the query plan of each statement. Exception: `sandboxes`, which has at most as many rows as the pools allow |

Also shown:

- A restart during a command keeps the script, its quota and the command, which runs once.
- An idle session leaves memory while its client stays connected, and the client gets events when it wakes. The test
  has a counter-example: a session with a forgotten timer stays in memory.
- A session deletes itself 30 days after its last use.
- Live: a deployment during a 60-second command did not disturb it. A connection that was idle for 4 minutes still worked.

`npm run check` repeats everything except the live tests.

## Found on the way

1. A quick run was over before the event stream started, so clients missed its messages. Events now start at the last
   entry before the prompt.
2. A prompt that arrived just when the active time ran out could start a run without a time limit. It is refused now.
3. A command id is unique only within one sandbox. The provider interface says so, and a check for providers tests it.
4. A call that ended just before a crash, before Pi stored its result, is asked for again instead of failing.

## Not shown

- Cost of the live version. Cloudflare's analytics for the new objects arrived late and incomplete, so they prove nothing yet. Stage 0 has numbers.
- Long conversations with compaction, and the size limits of 500 MB and 1 GB.
- The code and its one-token sign-in were not reviewed by anyone else. Stage 2 plans a separate security review.
