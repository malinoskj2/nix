{
  lib,
  nodejs_24,
  runCommand,
  writeShellApplication,
}:
let
  sources = [
    ./cli.ts
    ./pace.ts
    ./redact.ts
    ./render.ts
    ./session.ts
    ./stream.ts
  ];
  app = runCommand "reddit-answers-app" { } ''
    mkdir -p "$out"
    ${lib.concatMapStrings (file: ''
      cp ${file} "$out/${baseNameOf file}"
    '') sources}
  '';
  package = writeShellApplication {
    name = "reddit-answers";
    text = ''
      export NODE_USE_ENV_PROXY=1
      exec ${lib.getExe nodejs_24} ${app}/cli.ts "$@"
    '';
    meta.description = "Ask Reddit Answers a question, signed out, over plain HTTP";
  };
  tests = runCommand "reddit-answers-test" { } ''
    export HOME="$TMPDIR"
    cp -R ${app}/. .
    cp ${./cli.test.ts} cli.test.ts
    cp ${./stream.test.ts} stream.test.ts
    ${lib.getExe nodejs_24} --test cli.test.ts stream.test.ts
    touch "$out"
  '';
in
package.overrideAttrs (old: {
  passthru = (old.passthru or { }) // {
    tests.cli = tests;
  };
})
