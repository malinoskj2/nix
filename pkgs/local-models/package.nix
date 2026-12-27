{
  buildNpmPackage,
  coreutils,
  git,
  gnutar,
  lib,
  makeWrapper,
  nodejs_24,
  rsync,
  util-linux,
}:
buildNpmPackage (finalAttrs: {
  pname = "local-models";
  version = "0.1.0";
  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./archive-retired-models.mjs
      ./cache.ts
      ./catalog.ts
      ./cli.ts
      ./holds.ts
      ./launch.ts
      ./load-progress.ts
      ./local-models.js
      ./media-write.ts
      ./media-publication.ts
      ./peer.c
      ./peer.ts
      ./preflight.ts
      ./prune.ts
      ./reference.ts
      ./scan.ts
      ./sources.ts
      ./ssd-retirement.ts
      ./stage-commands.ts
      ./stage-service.ts
      ./staging.ts
      ./storage.ts
      ./sync.ts
      ./tier-cache.ts
      ./tier-policy.ts
      ./transfer.ts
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
    git
    gnutar
    makeWrapper
    rsync
    util-linux
  ];
  postBuild = ''
    $CC -shared -fPIC -O2 -Wall -Wextra -Werror \
      -I${lib.getDev nodejs_24}/include/node peer.c -o dist/peer.node
  '';
  passthru.tests.unit = finalAttrs.finalPackage.overrideAttrs {
    doCheck = true;
    checkPhase = ''
      runHook preCheck
      cp -r ${./test} test
      cp dist/peer.node peer.node
      npm run typecheck
      npm test
      runHook postCheck
    '';
  };
  postInstall = ''
    wrapProgram "$out/bin/local-models" --prefix PATH : "${
      lib.makeBinPath [
        coreutils
        git
        gnutar
        rsync
        util-linux
      ]
    }"
  '';
  meta = {
    description = "Pinned host model storage, synchronization and readiness";
    mainProgram = "local-models";
    platforms = lib.platforms.linux;
  };
})
