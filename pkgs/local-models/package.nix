{
  buildNpmPackage,
  coreutils,
  lib,
  makeWrapper,
  nodejs_24,
  util-linux,
}:
buildNpmPackage {
  pname = "local-models";
  version = "0.1.0";
  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./cache.ts
      ./catalog.ts
      ./cli.ts
      ./local-models.js
      ./prune.ts
      ./reference.ts
      ./storage.ts
      ./sync.ts
      ./transfer.ts
      ./test
      ./package.json
      ./package-lock.json
      ./tsconfig.json
      ./tsconfig.build.json
    ];
  };
  nodejs = nodejs_24;
  npmDepsHash = "sha256-92WN3QBifXdif8nXc4AdVCwAEovaENY0czKlt/2aghk=";
  nativeBuildInputs = [
    coreutils
    makeWrapper
    util-linux
  ];
  doCheck = true;
  checkPhase = ''
    runHook preCheck
    npm run typecheck
    npm test
    runHook postCheck
  '';
  postInstall = ''
    wrapProgram "$out/bin/local-models" --prefix PATH : "${lib.makeBinPath [ util-linux ]}"
  '';
  meta = {
    description = "Pinned host model storage, synchronization and readiness";
    mainProgram = "local-models";
    platforms = lib.platforms.linux;
  };
}
