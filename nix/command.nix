# The command `skymote`, with the source of both Workers and the Wrangler that `skymote apply` builds and deploys them with.
{ lib, buildNpmPackage, importNpmLock, makeWrapper, nodejs_24 }:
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
    mkdir -p $out/lib/skymote $out/bin
    cp -r package.json tsconfig.json packages node_modules $out/lib/skymote/
    makeWrapper ${lib.getExe nodejs_24} $out/bin/skymote --add-flags $out/lib/skymote/packages/skymote/bin/skymote.ts
    runHook postInstall
  '';
  meta.mainProgram = "skymote";
}
