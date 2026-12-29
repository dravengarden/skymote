# Sandboxes in Cloudflare Containers

Skymote can start its sandboxes in your own Cloudflare account. You need no machine, no Docker and no image. Each sandbox is one
container, and Cloudflare runs each container in a virtual machine of its own.

```jsonc
"sandboxes": {
  "cloud": { "container": "standard-1", "downloads": true }
}
```

Apply the directory, and ask for something that needs a command. The first sandbox of a deployment takes about 35 seconds, because Skymote
installs the tools once. Later ones are ready within a few seconds.

| Setting | |
|---|---|
| The name, here `cloud` | Any name. Sandboxes remember it, so another name makes the existing ones unavailable |
| `container` | `lite`, `basic`, or `standard-1` to `standard-4`. See the [sizes](https://developers.cloudflare.com/containers/platform/limits/) |
| `downloads` | `true` allows public npm packages and public GitHub repositories, read-only. Without it there is no network at all. Taking it away also counts for existing sandboxes, at the latest a minute after `apply`; allowing it only for new ones |
| `max` | Sandboxes for each session at the same time, 3 if you say nothing |
| `about` | What the model is told instead of our own description |

## What is inside

Debian with bash, git, Node 24, Python 3, gcc, make, jq and ripgrep. Commands start in `/work` and are root in their own machine. Python packages
cannot be installed, and nothing can be pushed.

Skymote starts Cloudflare's image `cloudflare/debian-trixie` in a container of its own, installs the packages of Debian there, and saves
a snapshot. Every sandbox begins with that snapshot. It is made again after 14 days, to get the corrections of Debian.

## What it keeps

- **Between commands** the files stay, and background processes end with their command.
- **After 5 minutes without use** the files are saved and the container ends. The next command brings them back.
- **After 24 hours without use,** or with its session, the sandbox is removed.
- **A new release** does not disturb a command. It runs once and gives its result.
- **If Cloudflare ends a container** before its files were saved, for example because its server is restarted, they are lost. The command is
  reported as lost and never started again, and the sandbox says that it has to be made again. It never goes on silently with old files.
  So keep work that matters in a repository, not in a sandbox.

## What it costs

Cloudflare bills containers by the second, and **the `budgets` of Skymote do not cover them**: those are for the model. At the
[list prices](https://developers.cloudflare.com/containers/platform/pricing/) of December 2026 a `standard-1` that computes all the time costs
about $0.07 an hour, and the Workers Paid plan includes about 6 hours of its memory a month. The 5 minutes before a container ends are
billed, too.

What bounds the cost are `max` and the limits on active minutes: 60 for a session, 300 a day. Set an alert at Cloudflare as well.

## What to know about safety

- A sandbox reaches nothing but what `downloads` allows. Such a request goes to your Worker, which checks it and builds it anew, without tokens or
  cookies. The rules are the same as in [downloads](downloads.md), and so is what remains: **a sandbox that can download must not hold secrets.**
- The virtual machine is Cloudflare's. How well it separates your commands from others is up to them.
- The program that takes the commands runs inside the container, with the same rights as the commands. A hostile command can lie about its
  own result, but it has no way to other sandboxes or to the session.
- Snapshots of removed sandboxes stay at Cloudflare for up to 30 days, because a Worker cannot delete them. `cf containers snapshots list`
  shows them.
- Containers and snapshots are in beta at Cloudflare.
