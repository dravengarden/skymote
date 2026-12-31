# The command `skymote`, with the source of both Workers and the Wrangler that `skymote apply` builds and deploys them with.
{ lib, stdenv, fetchurl, buildNpmPackage, importNpmLock, makeWrapper, nodejs_24 }:
let
  # The interface of `skymote chat`, https://github.com/dravengarden/acp-cli. Its releases have the program ready for each system.
  acp-cli = {
    version = "0.1.0";
    x86_64-linux = { target = "x86_64-unknown-linux-musl"; sha256 = "545924bc2e528e77b97b08f319b02c13297b19ef52ce22617f1dcfa432c8af0c"; };
    aarch64-linux = { target = "aarch64-unknown-linux-musl"; sha256 = "6f1b80068b10e9b0d1f0915711bae4506fe071b45a84df7eab3ae1e9242ac85e"; };
    aarch64-darwin = { target = "aarch64-apple-darwin"; sha256 = "5c73c6c6e6d203b2ed904e997cf4befce414f1f1c52c6e5b16a271f0b1e1189d"; };
  };
  build = acp-cli.${stdenv.hostPlatform.system};
  client = fetchurl {
    url = "https://github.com/dravengarden/acp-cli/releases/download/v${acp-cli.version}/acp-cli-${build.target}.tar.gz";
    inherit (build) sha256;
  };
in
buildNpmPackage {
  pname = "skymote";
  version = "0.1.0";
  src = lib.fileset.toSource { root = ../.; fileset = lib.fileset.unions [ ../package.json ../package-lock.json ../tsconfig.json ../packages ]; };
  nodejs = nodejs_24;
  npmDeps = importNpmLock { npmRoot = ../.; };
  npmConfigHook = importNpmLock.npmConfigHook;
  npmFlags = [ "--ignore-scripts" ];
  nativeBuildInputs = [ makeWrapper ];
  dontNpmBuild = true;
  # The whole workspace, because the Workers are built from it.
  installPhase = ''
    runHook preInstall
    mkdir -p $out/lib/skymote $out/bin $out/libexec
    tar -xzf ${client} -C $out/libexec acp-cli
    cp -r package.json tsconfig.json packages node_modules $out/lib/skymote/
    makeWrapper ${lib.getExe nodejs_24} $out/bin/skymote --add-flags $out/lib/skymote/packages/skymote/bin/skymote.ts \
      --set-default SKYMOTE_ACP_CLI $out/libexec/acp-cli
    runHook postInstall
  '';
  dontStrip = true; # The program for macOS is signed as it is.
  meta.mainProgram = "skymote";
}
