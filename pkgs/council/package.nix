{
  bash,
  lib,
  nodejs_24,
  runCommand,
  runCommandCC,
  writeShellApplication,
}:
let
  source = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./package.json
      ./src
    ];
  };
  fixtures = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./package.json
      ./src
      ./tests
    ];
  };
  directExec = runCommandCC "council-direct-exec" { } ''
    mkdir -p "$out/bin"
    "$CC" -std=c17 -D_POSIX_C_SOURCE=200809L -Wall -Wextra -Werror -O2 \
      ${./direct-exec.c} -o "$out/bin/council-direct-exec"
  '';
  council = writeShellApplication {
    name = "council";
    text = ''
      exec ${lib.getExe nodejs_24} ${source}/src/main.ts ${directExec}/bin/council-direct-exec "$@"
    '';
  };
in
council.overrideAttrs (old: {
  passthru = (old.passthru or { }) // {
    tests.council =
      runCommand "council-tests"
        {
          COUNCIL_COMMAND = lib.getExe council;
          COUNCIL_TEST_BASH = lib.getExe bash;
        }
        ''
          ${lib.getExe nodejs_24} --test ${fixtures}/tests/*.test.ts
          touch "$out"
        '';
  };
  meta = (old.meta or { }) // {
    description = "Ask Codex, Claude and Gemini the same review or question in parallel";
  };
})
