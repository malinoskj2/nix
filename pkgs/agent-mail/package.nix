{
  lib,
  esbuild,
  nodejs-slim,
  runCommand,
  symlinkJoin,
  writeShellApplication,
}:
let
  sources =
    withTests:
    builtins.path {
      name = "agent-mail-typescript";
      path = ./.;
      filter =
        path: type:
        type == "regular"
        && (lib.hasSuffix ".ts" path || baseNameOf path == "package.json")
        && (withTests || !(lib.hasSuffix ".test.ts" path || baseNameOf path == "fake-jmap.ts"));
    };

  programs = runCommand "agent-mail-programs" { nativeBuildInputs = [ esbuild ]; } ''
    esbuild ${sources false}/{broker,client}.ts --bundle --platform=node --format=esm --target=node24 --out-extension:.js=.mjs --outdir="$out"
  '';

  server = writeShellApplication {
    name = "agent-mail-broker";
    text = ''
      unset NODE_OPTIONS NODE_PATH
      exec ${lib.getExe nodejs-slim} --jitless ${programs}/broker.mjs "$@"
    '';
  };

  client = writeShellApplication {
    name = "agent-mail";
    text = ''
      unset NODE_OPTIONS NODE_PATH
      exec ${lib.getExe nodejs-slim} ${programs}/client.mjs "$@"
    '';
  };
in
symlinkJoin {
  name = "agent-mail";
  paths = [
    server
    client
  ];
  passthru = {
    inherit client;
    tests.mail = runCommand "agent-mail-tests" { nativeBuildInputs = [ nodejs-slim ]; } ''
      export MAIL_TEST_CLIENT=${lib.getExe client}
      export MAIL_TEST_BROKER=${lib.getExe server}
      node --test ${sources true}/mail.test.ts
      touch "$out"
    '';
  };
  meta = {
    description = "Per-agent Fastmail JMAP broker and its client";
    platforms = lib.platforms.linux;
    mainProgram = "agent-mail";
  };
}
