{
  coreutils,
  git,
  gnutar,
  lib,
  nodejs_24,
  rsync,
  runCommand,
  writeShellApplication,
  zstd,
}:
let
  runtimeInputs = [
    coreutils
    git
    gnutar
    rsync
    zstd
  ];
  package = writeShellApplication {
    name = "tmp-sweep";
    inherit runtimeInputs;
    text = ''
      exec ${lib.getExe nodejs_24} ${./tmp-sweep.ts} "$@"
    '';
    meta = {
      description = "Delete stale junk and archive idle files from checkouts' .tmp directories";
      platforms = lib.platforms.linux;
    };
  };
  tests = runCommand "tmp-sweep-test" { nativeBuildInputs = runtimeInputs ++ [ nodejs_24 ]; } ''
    export HOME="$TMPDIR"
    cp ${./tmp-sweep.ts} tmp-sweep.ts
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
