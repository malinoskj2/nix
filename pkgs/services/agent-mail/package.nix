{
  lib,
  blood-kit,
  broker-client,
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
    esbuild ${sources false}/broker.ts --bundle --platform=node --format=esm --target=node24 --out-extension:.js=.mjs --outdir="$out"
  '';

  server = writeShellApplication {
    name = "agent-mail-broker";
    text = ''
      unset NODE_OPTIONS NODE_PATH
      exec ${lib.getExe nodejs-slim} --jitless ${programs}/broker.mjs "$@"
    '';
  };

  client = blood-kit.buildTool {
    pname = "agent-mail";
    directory = ./.;
    description = "Read and send an agent's own mail through the host's mail broker";
    libraries = [ broker-client ];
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
    tests.unit = client.tests.unit;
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
