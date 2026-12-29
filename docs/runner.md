# Connect a machine

The runner gives Skymote sandboxes on a machine of yours. Each one is a Firecracker virtual machine. If you have
no such machine, use [Cloudflare Containers](containers.md). Both can be used at the same time.

**You need** an x86-64 NixOS machine with KVM. It needs no public address and no open port: `cloudflared` connects outwards.
By default Skymote uses at most 9 GiB of memory and 8 cores there, and 4 GiB of disk per sandbox. It creates no sandbox when less than 50 GiB would stay free.

## 1. Deploy without a machine

Run [`skymote apply`](deploy.md) once without this machine. The runner accepts one Worker only, so that Worker has to exist first.

## 2. Create the tunnel

```bash
wrangler tunnel create my-machine
wrangler vpc service create my-machine --type http --tunnel-id <tunnel id> --ipv4 127.0.0.1 --http-port 8390
```

Put the token of the tunnel into a file on the machine that only root can read, for example `/etc/skymote-secrets/tunnel-token`. Never put
it into the Nix configuration: Nix copies that into a store which everybody on the machine can read.

## 3. Turn on the runner

Add this repository to the inputs of your flake, import `skymote.nixosModules.default`, and set:

```nix
services.skymote-runner = {
  enable = true;
  token = {
    issuer = "https://oidc.cloudflare.com/accounts/<account id>";
    audience = "my-machine";              # any name; the same as in skymote.jsonc
    subject = "worker:<worker id>";       # the only Worker that may send commands
  };
  tunnel.tokenFile = "/etc/skymote-secrets/tunnel-token";
  # downloads.enable = true;              # public npm packages and GitHub repositories
};
```

`<worker id>` is the permanent id Cloudflare gave the Worker, not its name. Read [downloads](downloads.md) before you allow them: **a sandbox
that can download must not hold secrets.** All other limits are in `Limits` in [`runner/src/config.rs`](../runner/src/config.rs).

After the switch, a request without a token has to be refused:

```bash
systemctl is-active skymote-runner skymote-tunnel
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8390/     # 401
```

## 4. Tell Skymote

Add the machine to `skymote.jsonc` and apply it again:

```jsonc
"sandboxes": {
  "my-machine": { "vpcService": "<id of the VPC service>", "audience": "my-machine" }
}
```

The name is up to you. Sandboxes remember it, so another name makes the existing ones unavailable.

```bash
skymote ask -v "Create a sandbox and tell me its kernel and its free disk space."
```

## Operate

```bash
journalctl -u skymote-runner -u skymote-tunnel -f
systemctl stop skymote-tunnel        # cuts off Cloudflare at once
systemctl restart skymote-runner     # ends all virtual machines; running commands are reported as lost
```

To take access away for good, delete the tunnel at Cloudflare. What protects the machine, and what does not, is in
[section 5.2 of the design](design.md#52-one-virtual-machine-per-sandbox).
