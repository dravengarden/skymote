# The command `skymote`, with the source of both Workers and the Wrangler that `skymote apply` builds and deploys them with.
{ lib, stdenv, fetchurl, buildNpmPackage, importNpmLock, makeWrapper, nodejs_24 }:
let
  # The interface of `skymote chat`, https://github.com/dravengarden/acp-cli. Its releases have the program ready for each system.
  acp-cli = lib.importJSON ./acp-cli.json;
  build = acp-cli.builds.${stdenv.hostPlatform.system};
  client = fetchurl {
    url = "https://github.com/dravengarden/acp-cli/releases/download/v${acp-cli.version}/acp-cli-${build.target}.tar.gz";
    inherit (build) sha256;
  };
in
buildNpmPackage {
  pname = "skymote";
  version = "0.1.1";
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
