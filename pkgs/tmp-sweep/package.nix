{
  coreutils,
  git,
  gnutar,
  lib,
  nodejs_24,
  python3,
  rsync,
  runCommand,
  safe-git,
  writeShellApplication,
  zstd,
}:
let
  runtimeInputs = [
    coreutils
    gnutar
    python3
    rsync
    safe-git
    zstd
  ];
  app = runCommand "tmp-sweep-app" { } ''
    mkdir -p "$out"
    cp ${./tmp-sweep.ts} "$out/tmp-sweep.ts"
    cp ${./tmp-sweep-fs.py} "$out/tmp-sweep-fs.py"
  '';
  package = writeShellApplication {
    name = "tmp-sweep";
    inherit runtimeInputs;
    text = ''
      exec ${lib.getExe nodejs_24} ${app}/tmp-sweep.ts "$@"
    '';
    meta = {
      description = "Delete stale caches and archive idle files from checkouts' .tmp directories";
      platforms = lib.platforms.linux;
    };
  };
  tests =
    runCommand "tmp-sweep-test"
      {
        nativeBuildInputs = runtimeInputs ++ [
          git
          nodejs_24
        ];
        SAFE_GIT_PLANT = safe-git.plant;
      }
      ''
        export HOME="$TMPDIR"
        cp -R ${app}/. .
        cp ${./tmp-sweep.test.ts} tmp-sweep.test.ts
        node --test tmp-sweep.test.ts
        touch "$out"
      '';
in
package.overrideAttrs (old: {
  passthru = (old.passthru or { }) // {
    tests.sweep = tests;
  };
})
