{
  agent-sandbox,
  bash,
  blood-kit,
  coreutils,
  docker,
  iproute2,
  lib,
  nodejs-slim,
  orca-json,
  runCommand,
  util-linux,
}:

let
  bot-sandbox-refresh = blood-kit.buildTool {
    pname = "bot-sandbox-refresh";
    directory = ./.;
    description = "Restart idle Orca bots' sandboxes that run an outdated agent-sandbox image";
    runtimeInputs = [
      docker
      iproute2
      orca-json
    ];
  };
in
bot-sandbox-refresh.overrideAttrs (old: {
  postInstall = ''
    wrapProgram "$out/bin/bot-sandbox-refresh" \
      --set AGENT_SANDBOX_IMAGE_REF ${lib.escapeShellArg agent-sandbox.imageRef} \
      --set AGENT_SANDBOX_PREVIEW_PORTS_TOOL ${lib.getExe agent-sandbox.previewPorts}
  '';
  passthru.tests = old.passthru.tests // {
    # The unwrapped program, so the tests can put their own Docker and ip first on PATH.
    notify =
      runCommand "bot-sandbox-refresh-tests"
        {
          nativeBuildInputs = [
            bash
            coreutils
            nodejs-slim
            orca-json
            util-linux
          ];
        }
        ''
          mkdir bot-sandbox-refresh agent-sandbox
          cp ${./bot-sandbox-refresh.test.ts} bot-sandbox-refresh/bot-sandbox-refresh.test.ts
          cp ${../agent-sandbox/agent-sandbox-preview-ports.sh} agent-sandbox/agent-sandbox-preview-ports.sh
          cp ${../agent-sandbox/entrypoint.sh} agent-sandbox/entrypoint.sh
          export BOT_SANDBOX_REFRESH=${bot-sandbox-refresh}/bin/.bot-sandbox-refresh-wrapped
          node --test bot-sandbox-refresh/bot-sandbox-refresh.test.ts
          touch "$out"
        '';
  };
  meta = old.meta // {
    platforms = [ "x86_64-linux" ];
  };
})
