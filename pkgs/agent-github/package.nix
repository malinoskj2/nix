{
  agent-push,
  betterleaks-push-gate,
  esbuild,
  gh,
  git,
  lib,
  nodejs-slim,
  runCommand,
  symlinkJoin,
  unstable,
  writeShellApplication,
}:
let
  inherit (unstable) betterleaks;

  sources = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      (lib.fileset.fileFilter (file: file.hasExt "ts" || file.hasExt "json") ./.)
      ../agent-push/github.ts
      ../agent-push/lfs-upload.ts
      ../agent-push/lfs.ts
      ../agent-push/package.json
      ../agent-push/protocol.ts
      ../agent-push/push.ts
    ];
  };

  programs = runCommand "agent-github-programs" { nativeBuildInputs = [ esbuild ]; } ''
    cd ${sources}/agent-github
    esbuild broker.ts client.ts setup.ts --bundle --platform=node --format=esm --target=node24 \
      --out-extension:.js=.mjs --outdir="$out"
  '';

  unsetNode = "unset NODE_OPTIONS NODE_PATH NODE_COMPILE_CACHE NODE_V8_COVERAGE NODE_CHANNEL_FD NODE_CHANNEL_SERIALIZATION_MODE NODE_REDIRECT_WARNINGS";

  broker = writeShellApplication {
    name = "agent-github-broker";
    runtimeInputs = [
      betterleaks
      git
    ];
    text = ''
      ${unsetNode} NODE_USE_ENV_PROXY
      export AGENT_GITHUB_BETTERLEAKS_CONFIG=${betterleaks-push-gate.config}
      export AGENT_PUSH_BETTERLEAKS_CONFIG=${betterleaks-push-gate.config}
      exec ${lib.getExe nodejs-slim} --jitless --use-openssl-ca ${programs}/broker.mjs "$@"
    '';
  };

  client = writeShellApplication {
    name = "ghbot";
    runtimeInputs = [
      agent-push.client
      git
    ];
    text = ''
      ${unsetNode}
      export GHBOT_GH=''${GHBOT_GH:-${lib.getExe gh}}
      exec ${lib.getExe nodejs-slim} ${programs}/client.mjs "$@"
    '';
  };

  setup = writeShellApplication {
    name = "agent-github-setup";
    text = ''
      ${unsetNode}
      exec ${lib.getExe nodejs-slim} --use-openssl-ca ${programs}/setup.mjs "$@"
    '';
  };
in
symlinkJoin {
  name = "agent-github";
  paths = [
    broker
    client
    setup
  ];
  passthru = {
    inherit client setup;
    tests.github =
      runCommand "agent-github-tests"
        {
          nativeBuildInputs = [
            agent-push.client
            betterleaks
            git
            nodejs-slim
          ];
        }
        ''
          cp -r ${sources} src
          chmod -R u+w src
          cd src/agent-github
          export HOME=$TMPDIR
          export AGENT_GITHUB_TEST_CLIENT=${lib.getExe client}
          export AGENT_GITHUB_TEST_SETUP=${lib.getExe setup}
          export AGENT_GITHUB_TEST_PUSH=1
          export AGENT_GITHUB_BETTERLEAKS_CONFIG=${betterleaks-push-gate.config}
          node --test github.test.ts
          touch "$out"
        '';
  };
  meta = {
    description = "Per-bot GitHub App broker, its ghbot client and the owner's App setup helper";
    platforms = lib.platforms.linux;
    mainProgram = "ghbot";
  };
}
