# The skymote runner as a NixOS service. Three programs, each with only what it needs:
#   skymote-runner  starts virtual machines; reaches no network and sees no file of the host
#   skymote-tunnel  cloudflared; reaches Cloudflare's tunnel servers and the runner's port, nothing else
#   skymote-keys    fetches Cloudflare's public keys, so that the runner needs no network
{ config, lib, pkgs, ... }:
let
  cfg = config.services.skymote-runner;
  packages = import ./packages.nix pkgs;
  runner = lib.getExe packages.runner;
  settings = (pkgs.formats.toml { }).generate "runner.toml" {
    state_dir = "/var/lib/skymote-runner";
    run_dir = "/run/skymote-runner";
    token = { keys_file = "/run/skymote-keys/keys.json"; inherit (cfg.token) issuer audience subject; };
    image = { firecracker = cfg.firecracker; kernel = "${packages.guest-kernel}/vmlinux"; root = "${packages.guest-root}"; mkfs = "${pkgs.e2fsprogs}/bin/mkfs.ext4"; };
    inherit (cfg) limits;
  };
  hardened = {
    CapabilityBoundingSet = "";
    AmbientCapabilities = "";
    NoNewPrivileges = true;
    LockPersonality = true;
    MemoryDenyWriteExecute = true;
    PrivateTmp = true;
    PrivateUsers = true;
    PrivateIPC = true;
    ProtectClock = true;
    ProtectControlGroups = true;
    ProtectHostname = true;
    ProtectKernelLogs = true;
    ProtectKernelModules = true;
    ProtectKernelTunables = true;
    ProtectProc = "invisible";
    ProcSubset = "pid";
    RemoveIPC = true;
    RestrictNamespaces = true;
    RestrictRealtime = true;
    RestrictSUIDSGID = true;
    SystemCallArchitectures = "native";
    SystemCallFilter = [ "@system-service" "~@privileged @resources" ];
    SystemCallErrorNumber = "EPERM";
    UMask = "0077";
    LimitCORE = 0;
    IPAddressDeny = "any";
    KeyringMode = "private";
  };
in {
  options.services.skymote-runner = with lib; {
    enable = mkEnableOption "the skymote runner";
    port = mkOption { type = types.port; default = 8390; description = "Port on 127.0.0.1."; };
    token = {
      issuer = mkOption { type = types.str; description = "Who signs identity tokens."; };
      audience = mkOption { type = types.str; description = "The name of this machine in tokens."; };
      subject = mkOption { type = types.str; description = "The only Worker that may send requests."; };
    };
    limits = mkOption { type = types.attrsOf types.number; default = { }; description = "See `Limits` in runner/src/config.rs."; };
    memoryMax = mkOption { type = types.str; default = "9G"; description = "For all sandboxes together."; };
    cpuQuota = mkOption { type = types.str; default = "800%"; description = "For all sandboxes together."; };
    firecracker = mkOption { type = types.str; default = lib.getExe' pkgs.firecracker "firecracker"; defaultText = "firecracker"; internal = true; description = "Replaced only by tests."; };
    tunnel = {
      enable = mkEnableOption "the connection to Cloudflare" // { default = true; };
      tokenFile = mkOption { type = types.strMatching "/.*"; description = "File with the token of the tunnel, readable by root. A string, because Nix copies a path into its store, which everybody can read."; };
      edge = mkOption { type = types.listOf types.str; default = [ "198.41.192.167:7844" "198.41.200.13:7844" "198.41.192.67:7844" "198.41.200.193:7844" "198.41.192.57:7844" "198.41.200.33:7844" "198.41.192.107:7844" "198.41.200.233:7844" ]; description = "Fixed addresses of Cloudflare, so that no name lookup is needed."; };
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [{ assertion = !(cfg.tunnel.enable && lib.hasPrefix builtins.storeDir cfg.tunnel.tokenFile); message = "services.skymote-runner.tunnel.tokenFile must not be in the Nix store"; }];

    users.users.skymote-runner = { isSystemUser = true; group = "skymote-runner"; extraGroups = [ "kvm" ]; };
    users.groups.skymote-runner = { };
    users.users.skymote-tunnel = { isSystemUser = true; group = "skymote-tunnel"; };
    users.groups.skymote-tunnel = { };

    systemd.slices.skymote.sliceConfig = { MemoryMax = cfg.memoryMax; MemorySwapMax = 0; CPUQuota = cfg.cpuQuota; CPUWeight = 20; IOWeight = 20; TasksMax = 512; };

    # Opened by systemd, so that the runner needs no network.
    systemd.sockets.skymote-runner = { wantedBy = [ "sockets.target" ]; socketConfig.ListenStream = "127.0.0.1:${toString cfg.port}"; };

    systemd.services.skymote-runner = {
      description = "skymote sandboxes";
      wantedBy = [ "multi-user.target" ];
      requires = [ "skymote-runner.socket" ];
      wants = [ "skymote-keys.service" ];
      after = [ "skymote-runner.socket" "skymote-keys.service" ];
      confinement = { enable = true; mode = "full-apivfs"; binSh = null; };
      serviceConfig = hardened // {
        ExecStart = "${runner} serve ${settings}";
        User = "skymote-runner";
        Group = "skymote-runner";
        SupplementaryGroups = [ "kvm" ];
        Slice = "skymote.slice";
        StateDirectory = "skymote-runner";
        StateDirectoryMode = "0700";
        RuntimeDirectory = "skymote-runner";
        RuntimeDirectoryMode = "0700";
        BindReadOnlyPaths = [ "/run/skymote-keys" ];
        BindPaths = [ "/dev/kvm" ];
        DevicePolicy = "closed";
        DeviceAllow = [ "/dev/kvm rw" ];
        PrivateUsers = false; # the group kvm would be lost
        PrivateNetwork = true;
        RestrictAddressFamilies = [ "AF_UNIX" ];
        IPAddressAllow = [ "127.0.0.1" ]; # for the socket from systemd
        LimitNOFILE = 8192;
        SystemCallFilter = [ "@system-service" "@sandbox" "~@privileged" "setrlimit" "prlimit64" ];
        OOMScoreAdjust = 800;
        OOMPolicy = "continue";
        KillMode = "control-group";
        KillSignal = "SIGKILL"; # nothing to save: finished results are on disk already
        Restart = "always";
        RestartSec = 2;
      };
    };

    systemd.services.skymote-keys = {
      description = "Public keys that sign requests to the skymote runner";
      wants = [ "network-online.target" ];
      after = [ "network-online.target" ];
      startAt = "*:0/10";
      path = [ pkgs.curl pkgs.jq ];
      script = ''
        curl --fail --silent --show-error --proto =https --max-time 20 --max-filesize 65536 --output "$RUNTIME_DIRECTORY/new" ${lib.escapeShellArg "${cfg.token.issuer}/.well-known/jwks.json"}
        jq -e '.keys | type == "array" and length > 0' "$RUNTIME_DIRECTORY/new" > /dev/null
        chmod 0644 "$RUNTIME_DIRECTORY/new"
        mv "$RUNTIME_DIRECTORY/new" "$RUNTIME_DIRECTORY/keys.json"
      '';
      serviceConfig = builtins.removeAttrs hardened [ "IPAddressDeny" ] // {
        Type = "oneshot";
        DynamicUser = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        RuntimeDirectory = "skymote-keys";
        RuntimeDirectoryMode = "0755";
        RuntimeDirectoryPreserve = true;
        RestrictAddressFamilies = [ "AF_UNIX" "AF_INET" "AF_INET6" ];
      };
    };

    systemd.services.skymote-tunnel = lib.mkIf cfg.tunnel.enable {
      description = "Connection from Cloudflare to the skymote runner";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" ];
      after = [ "network-online.target" "skymote-runner.service" ];
      confinement = { enable = true; mode = "full-apivfs"; binSh = null; };
      serviceConfig = hardened // {
        # Whoever controls the Cloudflare account decides where the tunnel leads. Here it can lead only to the runner:
        # addresses are limited by systemd, ports by Landlock.
        ExecStart = lib.concatStringsSep " " ([
          "${runner} confine --network tcp --ro /nix/store --ro \${CREDENTIALS_DIRECTORY}/token --ro /proc --ro /dev/urandom --rw /dev/null"
          "--connect 7844 --connect ${toString cfg.port} --bind ${toString (cfg.port + 1)} --"
          "${lib.getExe pkgs.cloudflared} tunnel --no-autoupdate --protocol http2 --edge-ip-version 4 --management-diagnostics=false --metrics 127.0.0.1:${toString (cfg.port + 1)}"
        ] ++ map (e: "--edge ${e}") cfg.tunnel.edge ++ [ "run --token-file \${CREDENTIALS_DIRECTORY}/token" ]);
        LoadCredential = "token:${cfg.tunnel.tokenFile}";
        User = "skymote-tunnel";
        Group = "skymote-tunnel";
        Slice = "skymote.slice";
        PrivateDevices = true;
        RestrictAddressFamilies = [ "AF_UNIX" "AF_INET" ];
        IPAddressAllow = [ "127.0.0.1" "198.41.192.0/24" "198.41.200.0/24" ];
        SocketBindDeny = "any";
        SocketBindAllow = "ipv4:tcp:${toString (cfg.port + 1)}";
        SystemCallFilter = [ "@system-service" "@sandbox" "~@privileged" ];
        MemoryMax = "512M";
        Restart = "always";
        RestartSec = 5;
      };
    };
  };
}
