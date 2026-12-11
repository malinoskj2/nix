{
  betterleaks-push-gate,
  esbuild,
  git,
  lib,
  nodejs-slim,
  runCommand,
  safe-git,
  stdenv,
  symlinkJoin,
  unstable,
  writeShellApplication,
}:
let
  inherit (unstable) betterleaks;

  scripts =
    runCommand "agent-push-scripts"
      {
        nativeBuildInputs = [
          esbuild
          stdenv.cc
        ];
        outputs = [
          "out"
          "client"
        ];
      }
      ''
        cd ${./.}
        esbuild gateway.ts --bundle --platform=node --target=node24 --format=esm --outfile="$out/gateway.mjs"
        esbuild sandbox-push.ts --bundle --platform=node --target=node24 --format=esm --outfile="$client/sandbox-push.mjs"
        cc -shared -fPIC -I ${lib.getDev nodejs-slim}/include/node \
          unix-socket.c -o "$out/unix-socket.node"
        cp "$out/unix-socket.node" "$client/unix-socket.node"
      '';

  server = writeShellApplication {
    name = "agent-push";
    runtimeInputs = [
      betterleaks
      git
    ];
    text = ''
      unset NODE_OPTIONS NODE_PATH NODE_COMPILE_CACHE NODE_V8_COVERAGE NODE_CHANNEL_FD NODE_CHANNEL_SERIALIZATION_MODE NODE_REDIRECT_WARNINGS NODE_USE_ENV_PROXY
      export AGENT_PUSH_BETTERLEAKS_CONFIG=${betterleaks-push-gate.config}
      exec ${lib.getExe nodejs-slim} --jitless --use-openssl-ca ${scripts}/gateway.mjs "$@"
    '';
  };

  client = writeShellApplication {
    name = "sandbox-push";
    runtimeInputs = [ safe-git ];
    text = ''
      unset NODE_OPTIONS NODE_PATH NODE_COMPILE_CACHE NODE_V8_COVERAGE NODE_CHANNEL_FD NODE_CHANNEL_SERIALIZATION_MODE NODE_REDIRECT_WARNINGS
      exec ${lib.getExe nodejs-slim} ${scripts.client}/sandbox-push.mjs "$@"
    '';
  };
in
symlinkJoin {
  name = "agent-push";
  paths = [
    server
    client
  ];
  passthru = {
    inherit client;
    tests.push =
      runCommand "agent-push-tests"
        {
          nativeBuildInputs = [
            betterleaks
            git
            nodejs-slim
            server
            stdenv.cc
            client
          ];
          SAFE_GIT_PLANT = safe-git.plant;
        }
        ''
          cc ${./mdwe-exec.c} -o mdwe-exec
          export PATH="$PWD:$PATH"
          grep -qF 'AGENT_PUSH_BETTERLEAKS_CONFIG=${betterleaks-push-gate.config}' ${server}/bin/agent-push
          grep -qF '"--config"' ${scripts}/gateway.mjs
          cp ${./push.test.ts} push.test.ts
          HOME=$TMPDIR node --test push.test.ts
          touch "$out"
        '';
  };
  meta = {
    description = "Push gateway that pushes sandbox branches to GitHub with short-lived GitHub App tokens";
    platforms = lib.platforms.linux;
    mainProgram = "sandbox-push";
  };
}
