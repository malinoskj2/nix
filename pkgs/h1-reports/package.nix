{
  lib,
  nodejs_24,
  runCommand,
  writeShellApplication,
}:
let
  sources = [
    ./cli.ts
    ./commands.ts
    ./hackerone.ts
    ./http.ts
    ./render.ts
    ./types.ts
  ];
  app = runCommand "h1-reports-app" { } ''
    mkdir -p "$out"
    ${lib.concatMapStrings (file: ''
      cp ${file} "$out/${baseNameOf file}"
    '') sources}
  '';
  package = writeShellApplication {
    name = "h1-reports";
    text = ''
      export NODE_USE_ENV_PROXY=1
      exec ${lib.getExe nodejs_24} ${app}/cli.ts "$@"
    '';
    meta.description = "Export publicly disclosed HackerOne Hacktivity reports to Markdown";
  };
  tests = runCommand "h1-reports-test" { } ''
    export HOME="$TMPDIR"
    cp -R ${app}/. .
    cp ${./network.test.ts} network.test.ts
    cp ${./render.test.ts} render.test.ts
    cp -R ${./fixtures} fixtures
    ${lib.getExe nodejs_24} --test network.test.ts render.test.ts
    touch "$out"
  '';
in
package.overrideAttrs (old: {
  passthru = (old.passthru or { }) // {
    tests.unit = tests;
  };
})
