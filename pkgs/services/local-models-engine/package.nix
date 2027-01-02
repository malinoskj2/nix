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
  pname = "local-models-engine";
  version = "0.1.0";
  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./archive-retired-models.mjs
      ./cache.ts
      ./catalog.ts
      ./cli.ts
      ./holds.ts
      ./local-models-engine.js
      ./media-write.ts
      ./media-publication.ts
      ./peer.c
      ./peer.ts
      ./prune.ts
      ./reference.ts
      ./select.ts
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
  npmDepsHash = "sha256-2j7HvycuPPnENqaS6dOFfmhIemRRtp1A7HXhR6MUAXU=";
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
  passthru.testedWith =
    executable:
    finalAttrs.finalPackage.overrideAttrs {
      doCheck = true;
      env.LOCAL_MODELS_TEST_EXECUTABLE = executable;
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
    wrapProgram "$out/bin/local-models-engine" --prefix PATH : "${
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
    description = "Host model storage, synchronization and SSD placement behind local-models";
    mainProgram = "local-models-engine";
    platforms = lib.platforms.linux;
  };
})
