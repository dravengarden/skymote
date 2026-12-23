pkgs: rec {
  runner = pkgs.rustPlatform.buildRustPackage {
    pname = "skymote-runner";
    version = "0.1.0";
    src = pkgs.lib.fileset.toSource { root = ../runner; fileset = pkgs.lib.fileset.unions [ ../runner/Cargo.toml ../runner/Cargo.lock ../runner/src ../runner/guest ]; };
    cargoLock.lockFile = ../runner/Cargo.lock;
    cargoBuildFlags = [ "--workspace" ];
    outputs = [ "out" "guest" ];
    postInstall = "mkdir -p $guest/bin; mv $out/bin/skymote-guest $guest/bin/";
    meta.mainProgram = "skymote-runner";
  };
  guest-kernel = pkgs.callPackage ./guest-kernel.nix { };
  guest-root = pkgs.callPackage ./guest-root.nix {
    guest = runner.guest;
    tools = with pkgs; [ bashInteractive coreutils findutils gnugrep gnused gawk diffutils patch gnutar gzip xz zstd unzip which file less procps util-linux tree jq ripgrep fd git nodejs_24 python3 gcc gnumake pkg-config ];
  };
}
