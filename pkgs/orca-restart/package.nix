{
  lib,
  nodejs_24,
  runCommand,
  systemd,
  writeShellApplication,
}:
let
  app = runCommand "orca-restart-app" { } ''
    mkdir -p "$out"
    cp ${./main.ts} "$out/main.ts"
    cp ${./orca-restart.ts} "$out/orca-restart.ts"
  '';
  package = writeShellApplication {
    name = "orca-restart";
    runtimeInputs = [ systemd ];
    text = ''
      exec ${lib.getExe nodejs_24} ${app}/main.ts "$@"
    '';
    meta = {
      description = "Restart the desktop Orca from outside its process tree and wake the agents it interrupted";
      platforms = lib.platforms.linux;
    };
  };
  tests =
    runCommand "orca-restart-tests"
      {
        nativeBuildInputs = [ nodejs_24 ];
      }
      ''
        export HOME="$TMPDIR"
        cp ${app}/main.ts ${app}/orca-restart.ts .
        cp ${./orca-restart.test.ts} orca-restart.test.ts
        node --test orca-restart.test.ts
        touch "$out"
      '';
in
package.overrideAttrs (old: {
  passthru = (old.passthru or { }) // {
    tests.unit = tests;
  };
})
