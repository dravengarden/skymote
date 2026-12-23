# `nix build .#checks.x86_64-linux.machine -L`: the runner, its limits and attacks on it, in a disposable machine.
{ pkgs, module }:
let
  source = pkgs.runCommand "skymote-machine-test" { } ''
    mkdir -p $out/node_modules/@skymote $out/packages
    cp -r ${../packages/sandbox} $out/packages/sandbox; cp -r ${../packages/sandbox-runner} $out/packages/sandbox-runner
    ln -s ../../packages/sandbox $out/node_modules/@skymote/sandbox
  '';
  probe = pkgs.writeScriptBin "cloudflared" "#!${pkgs.python3}/bin/python3 -I\n${builtins.readFile ./probe.py}";
  common = { lib, ... }: {
    imports = [ module ];
    virtualisation = { memorySize = 5120; cores = 6; diskSize = 12288; };
    services.openssh.enable = true;
    networking.firewall.enable = false;
    environment.systemPackages = [ pkgs.nodejs_24 pkgs.openssl pkgs.jq ];
    services.skymote-runner = {
      enable = true;
      token = { issuer = "https://issuer.test"; audience = "machine-a"; subject = "worker-a"; };
      limits = { sandboxes = 20; memory_mib = 640; disk_mib = 512; keep_free_mib = 1024; unwatched_seconds = 10; idle_seconds = 8; };
      tunnel = { enable = lib.mkDefault false; tokenFile = "/run/tunnel-token"; };
    };
    # The issuer of this test is a file.
    systemd.services.skymote-keys = { script = lib.mkForce "cp /etc/keys.json $RUNTIME_DIRECTORY/keys.json; chmod 644 $RUNTIME_DIRECTORY/keys.json"; };
    systemd.services.make-keys = {
      wantedBy = [ "multi-user.target" ]; before = [ "skymote-keys.service" ]; requiredBy = [ "skymote-keys.service" ]; serviceConfig = { Type = "oneshot"; RemainAfterExit = true; };
      script = ''
        ${pkgs.openssl}/bin/openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out /root/key.pem
        ${pkgs.nodejs_24}/bin/node -e 'const c=require("crypto"),f=require("fs");const j=c.createPublicKey(f.readFileSync("/root/key.pem")).export({format:"jwk"});f.writeFileSync("/etc/keys.json",JSON.stringify({keys:[{...j,kid:"k1",alg:"ES256",use:"sig"}]}))'
        # Well-formed, so that cloudflared starts and tries to connect.
        echo '{"a":"00000000000000000000000000000000","t":"00000000-0000-0000-0000-000000000000","s":"AAAA"}' | ${pkgs.coreutils}/bin/base64 -w0 > /run/tunnel-token
      '';
    };
    systemd.services.other-service = { wantedBy = [ "multi-user.target" ]; script = "${pkgs.python3}/bin/python3 -m http.server 9222 --bind 0.0.0.0 --directory /var/empty"; };
  };
in pkgs.testers.runNixOSTest {
  name = "skymote-machine";
  nodes.machine = { ... }: { imports = [ common ]; services.skymote-runner.tunnel.enable = true; };
  nodes.probed = { ... }: {
    imports = [ common ];
    services.skymote-runner = { firecracker = pkgs.lib.mkForce "${probe}/bin/cloudflared"; tunnel.enable = true; };
    nixpkgs.pkgs = pkgs.lib.mkForce (pkgs.extend (_: _: { cloudflared = probe // { meta.mainProgram = "cloudflared"; }; }));
  };
  testScript = ''
    import json
    env = "RUNNER=http://127.0.0.1:8390 KEY=/root/key.pem"
    def node(machine, only=""):
        status, out = machine.execute(f"cd ${source} && {env} ONLY={only} node --test-reporter=spec packages/sandbox-runner/test/machine.ts 2>&1", timeout=600)
        print(out)
        assert status == 0, f"failed: {only or 'main'}"
    vms = "pgrep -c firecracker || true"

    start_all()
    for m in (machine, probed):
        m.wait_for_unit("skymote-runner.service"); m.wait_for_open_port(8390)
    print(machine.execute("systemd-analyze security skymote-runner.service skymote-keys.service --no-pager | tail -5")[1])

    with subtest("provider, tokens, limits and isolation"):
        node(machine)

    with subtest("the real cloudflared works with its rules"):
        said = machine.wait_until_succeeds("journalctl -u skymote-tunnel -o cat | grep -i -E 'dial|unreachable|timeout' && journalctl -u skymote-tunnel -o cat", timeout=60); print(said[-4000:])
        machine.succeed("systemctl is-active skymote-tunnel && curl -s 127.0.0.1:8391/metrics | grep -q cloudflared_")
        # Name lookups and ICMP are refused on purpose; it has fixed addresses.
        assert not [l for l in said.splitlines() if "dial tcp" in l and "unreachable" not in l], "a rule is in its way"

    with subtest("without good keys nobody gets in"):
        node(machine, "keys-good")
        for bad in ("rm $K", "echo > $K", "echo '{\"keys\":[]}' > $K"):
            machine.succeed("K=/run/skymote-keys/keys.json; test -e /root/keys || cp $K /root/keys; " + bad); node(machine, "keys-bad")
        machine.succeed("cp /root/keys /run/skymote-keys/keys.json; chmod 644 /run/skymote-keys/keys.json"); node(machine, "keys-good")

    with subtest("no virtual machine is left when every sandbox is gone"):
        machine.wait_until_succeeds("! pgrep firecracker", timeout=20)
        assert machine.succeed("ls -A /run/skymote-runner") == ""

    with subtest("a killed runner leaves no process, and its command is lost, not repeated"):
        node(machine, "start")
        assert machine.succeed(vms).strip() == "1"
        machine.succeed("systemctl kill -s KILL --kill-whom=main skymote-runner.service")
        machine.wait_until_succeeds("! pgrep firecracker", timeout=10); machine.wait_for_open_port(8390)
        node(machine, "lost")

    with subtest("an idle sandbox has no process"):
        machine.wait_until_succeeds("! pgrep firecracker", timeout=25)

    with subtest("a command nobody asks about ends"):
        machine.succeed("rm -rf /var/lib/skymote-runner/boxes/*"); node(machine, "start"); assert machine.succeed(vms).strip() == "1"
        machine.fail("ls /var/lib/skymote-runner/boxes/*/ops/*.json")
        machine.wait_until_succeeds("grep -q '\"stopped\":\"lost\"' /var/lib/skymote-runner/boxes/*/ops/*.json", timeout=20) # idle machines write none
        machine.wait_until_succeeds("! pgrep firecracker", timeout=40)

    with subtest("the disk of a sandbox is taken from the free space at once"):
        assert int(machine.succeed("du -m /var/lib/skymote-runner/boxes/*/disk | cut -f1")) >= 512

    with subtest("an unused sandbox is removed"):
        machine.succeed("touch -d '25 hours ago' /var/lib/skymote-runner/boxes/*/used"); machine.sleep(8); node(machine, "gone")
        assert machine.succeed("ls /var/lib/skymote-runner/boxes /var/lib/skymote-runner/unfinished /run/skymote-runner | grep -c '^[0-9a-f]' || true").strip() == "0"

    with subtest("a program does not start if its rules cannot be applied"):
        machine.fail("${pkgs.lib.getExe (import ./packages.nix pkgs).runner} confine --ro /missing -- /bin/sh -c true")

    def denied(text, allowed):
        found = json.loads(text.split("PROBE ", 1)[1].splitlines()[0]); print(json.dumps(found, indent=1))
        for name, result in found.items():
            assert result.startswith("DENIED") != (name in allowed), f"{name}: {result}"

    with subtest("the probe finds the way in where nothing is confined"):
        found = json.loads(probed.succeed("timeout 8 ${probe}/bin/cloudflared || true").split("PROBE ", 1)[1].splitlines()[0])
        for name in ("runner", "ssh", "service", "udp", "dbus", "bind", "shadow", "home", "boxes", "state", "keys", "system", "signal", "memory", "environ", "namespace", "vda", "tmp", "udplocal", "udpbind", "mptcp", "machines", "peer"):
            assert not found[name].startswith("DENIED"), f"{name}: {found[name]}"

    with subtest("a virtual machine program that was taken over gets nowhere"):
        node(probed, "probe")
        denied(probed.succeed("cat /var/lib/skymote-runner/boxes/*/disk | tr -d '\\0' | grep -a PROBE | head -1"), {"kvm", "bound"})

    with subtest("a tunnel that was taken over reaches only the runner"):
        denied(probed.wait_until_succeeds("journalctl -u skymote-tunnel -o cat | grep PROBE"), {"runner"})
  '';
}
