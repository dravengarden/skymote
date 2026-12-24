pkgs: rec {
  runner = pkgs.rustPlatform.buildRustPackage {
    pname = "skymote-runner";
    version = "0.1.0";
    src = pkgs.lib.fileset.toSource { root = ../runner; fileset = pkgs.lib.fileset.unions [ ../runner/Cargo.toml ../runner/Cargo.lock ../runner/src ../runner/guest ../runner/fetch ]; };
    cargoLock.lockFile = ../runner/Cargo.lock;
    preBuild = "unset AWS_LC_SYS_USE_SYSTEM"; # build the version that the lock file names
    cargoBuildFlags = [ "--workspace" ];
    outputs = [ "out" "guest" "fetch" ];
    postInstall = "mkdir -p $guest/bin $fetch/bin; mv $out/bin/skymote-guest $guest/bin/; mv $out/bin/skymote-fetch $fetch/bin/";
    meta.mainProgram = "skymote-runner";
  };
  guest-kernel = pkgs.callPackage ./guest-kernel.nix { };
  guest-root = pkgs.callPackage ./guest-root.nix {
    guest = runner.guest;
    tools = with pkgs; [ bashInteractive coreutils findutils gnugrep gnused gawk diffutils patch gnutar gzip xz zstd unzip which file less procps util-linux tree jq ripgrep fd git nodejs_24 python3 gcc gnumake pkg-config ];
  };
}
