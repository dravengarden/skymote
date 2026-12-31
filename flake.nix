{
  description = "skymote development shell";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  outputs = { nixpkgs, ... }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ];
      each = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in {
      devShells = each (pkgs: {
        default = pkgs.mkShell {
          packages = with pkgs; [ nodejs_24 bun jq cloudflared ] ++ pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux [ cargo rustc clippy rustfmt gcc ];
        };
      });
      packages = nixpkgs.lib.recursiveUpdate (each (pkgs: { skymote = pkgs.callPackage ./nix/command.nix { }; }))
        { x86_64-linux = import ./nix/packages.nix nixpkgs.legacyPackages.x86_64-linux; };
      checks.x86_64-linux.machine = import ./nix/tests.nix { pkgs = nixpkgs.legacyPackages.x86_64-linux; module = ./nix/module.nix; };
      nixosModules.default = import ./nix/module.nix;
    };
}
