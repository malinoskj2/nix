{
  agent-sandbox,
  bash,
  coreutils,
  docker,
  gnugrep,
  gnused,
  iproute2,
  jq,
  lib,
  nodejs-slim,
  runCommand,
  util-linux,
  writeShellApplication,
}:

writeShellApplication {
  name = "bot-sandbox-refresh";
  runtimeInputs = [
    coreutils
    docker
    gnugrep
    gnused
    iproute2
    jq
  ];
  runtimeEnv.AGENT_SANDBOX_PREVIEW_PORTS_TOOL = lib.getExe agent-sandbox.previewPorts;
  # Quoted by hand: runtimeEnv leaves agent-sandbox:<hash> bare, which ShellCheck can read as arithmetic.
  text = ''
    export AGENT_SANDBOX_IMAGE_REF="${agent-sandbox.imageRef}"
  ''
  + builtins.readFile ./bot-sandbox-refresh.sh;
  passthru.tests.notify =
    runCommand "bot-sandbox-refresh-tests"
      {
        nativeBuildInputs = [
          bash
          coreutils
          gnugrep
          gnused
          jq
          nodejs-slim
          util-linux
        ];
      }
      ''
        mkdir bot-sandbox-refresh agent-sandbox
        cp ${./bot-sandbox-refresh.test.ts} bot-sandbox-refresh/bot-sandbox-refresh.test.ts
        cp ${./bot-sandbox-refresh.sh} bot-sandbox-refresh/bot-sandbox-refresh.sh
        cp ${../agent-sandbox/agent-sandbox-preview-ports.sh} agent-sandbox/agent-sandbox-preview-ports.sh
        cp ${../agent-sandbox/entrypoint.sh} agent-sandbox/entrypoint.sh
        node --test bot-sandbox-refresh/bot-sandbox-refresh.test.ts
        touch "$out"
      '';
  meta = {
    description = "Restart idle Orca bots' sandboxes that run an outdated agent-sandbox image";
    platforms = [ "x86_64-linux" ];
  };
}
