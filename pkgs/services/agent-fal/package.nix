{
  lib,
  blood-kit,
  broker-client,
  esbuild,
  openssl,
  nodejs-slim,
  runCommand,
  stdenv,
  symlinkJoin,
  writeShellApplication,
}:
let
  sources =
    withTests:
    builtins.path {
      name = "agent-fal-typescript";
      path = ./.;
      filter =
        path: type:
        type == "regular"
        && (lib.hasSuffix ".ts" path || baseNameOf path == "package.json")
        && (withTests || !(lib.hasSuffix ".test.ts" path || baseNameOf path == "catalog-diff.ts"));
    };

  unsetNode = "unset NODE_OPTIONS NODE_PATH NODE_COMPILE_CACHE NODE_V8_COVERAGE NODE_CHANNEL_FD NODE_CHANNEL_SERIALIZATION_MODE NODE_REDIRECT_WARNINGS";

  programs =
    runCommand "agent-fal-programs"
      {
        nativeBuildInputs = [
          esbuild
          stdenv.cc
        ];
      }
      ''
        esbuild ${sources false}/broker.ts --bundle --platform=node --format=esm --target=node24 \
          --out-extension:.js=.mjs --outdir="$out"
        cc -shared -fPIC -I ${lib.getDev nodejs-slim}/include/node \
          ${../agent-github/push/unix-socket.c} -o "$out/unix-socket.node"
      '';

  server = writeShellApplication {
    name = "agent-fal-broker";
    text = ''
      ${unsetNode} NODE_USE_ENV_PROXY
      exec ${lib.getExe nodejs-slim} --jitless --use-openssl-ca ${programs}/broker.mjs "$@"
    '';
  };

  client = blood-kit.buildTool {
    pname = "fal";
    directory = ./.;
    description = "Run fal.ai models through the host's fal broker";
    libraries = [ broker-client ];
  };
in
symlinkJoin {
  name = "agent-fal";
  paths = [
    server
    client
  ];
  passthru = {
    inherit client;
    tests.unit = client.tests.unit;
    tests.fal =
      runCommand "agent-fal-tests"
        {
          nativeBuildInputs = [
            nodejs-slim
            openssl
          ];
        }
        ''
          export FAL_TEST_CLIENT=${lib.getExe client} FAL_TEST_BROKER=${programs}/broker.mjs
          cp ${sources true}/*.ts .
          HOME=$TMPDIR node --test fal.test.ts
          touch "$out"
        '';
  };
  meta = {
    description = "Host broker that runs fal.ai models for agents within spend caps, and its client";
    platforms = lib.platforms.linux;
    mainProgram = "fal";
  };
}
