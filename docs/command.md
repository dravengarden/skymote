# The command

## Install

```bash
curl -fsSL https://dravengarden.github.io/skymote/install.sh | sh
```

This is for a Mac with Apple silicon, or Linux on x86-64 or ARM. It needs neither Nix nor Node. It checks the
[release](https://github.com/dravengarden/skymote/releases) against its checksums, writes `~/.local/share/skymote` and links
`~/.local/bin/skymote`. Run it again to update. With Nix: `nix profile add github:dravengarden/skymote#skymote`.

The downloaded program does everything except `apply` and `machines add`, which [need the source](deploy.md#the-command).

## Use

`skymote help` lists every command, and `skymote help <command>` explains one. This page covers what the help is too short for.

```bash
skymote                                 # talk to it in this terminal; also: skymote chat
skymote chat --resume                   # choose an earlier session; -s <id> opens one
skymote ask "What can you do?"          # a new session; -s <id> continues one, -v shows the scripts
git diff | skymote ask -                # `-` reads the prompt from stdin
skymote list                            # also: show, wait, stop, pin, unpin, rm
skymote status                          # who this machine is, and the money spent on the model
```

The work goes on in the cloud if the command is stopped or the laptop is closed. `skymote wait <id>` picks up the answer.

## In the terminal

`skymote chat` is [acp-cli](https://github.com/dravengarden/acp-cli), which comes with it. It gets the address and the token from
`skymote`, so there is nothing else to set up. `?` shows its keys, and its settings are in `~/.config/acp-cli/config.toml`. Without a terminal,
or on a machine that has no access yet, `skymote` alone prints the help. `SKYMOTE_ACP_CLI` names another program to use.

## For programs and agents

Every command takes `--json`. Then stdout has exactly one JSON value, also after a failure:
`{"error":{"code":"confirmation_needed","message":"…","hint":"…"}}`. Progress goes to stderr. `skymote help --json` lists all commands and options.

| Exit code | Meaning |
|---|---|
| 0 | Done |
| 1 | Failed; see `error.code` |
| 2 | Wrong use. Nothing was sent |
| 3 | A confirmation is needed, and nothing was changed |
| 4 | This machine has no access |
| 5 | `--timeout` is over, but the session goes on. Continue with `skymote wait <id>` |

It never waits for an answer from a keyboard with `--json` or without a terminal. Unknown words are errors and do not become a prompt.

## Machines

Each machine has its own token, which ends after `tokenDays` and can be revoked. To add one takes the login of Wrangler, so a token cannot
create another. The token is never shown unless `--print` says so.

```bash
skymote machines add hawk --save -C my-skymote --url https://<address>      # this machine
skymote machines add falcon --print -C my-skymote | ssh falcon skymote login --url https://<address>
ssh server skymote machines add laptop --print -C my-skymote | skymote login --url https://<address>       # the same from the other side
skymote machines                                                            # who has access, and when it was last used
skymote machines revoke falcon
```

A revoked machine can do nothing more from its next message on, and after at most a minute nothing is sent to it. The command keeps address and
token in `~/.config/skymote/`, or takes them from `SKYMOTE_URL` and `SKYMOTE_TOKEN`.

## Other clients

Any client of the [Agent Client Protocol](https://agentclientprotocol.com) v2 that supports WebSocket works, too, at
`wss://<address>/acp` with such a token. With `acp-cli`: `acp-cli servers add skymote wss://<address>/acp`.
