{
  bash,
  blood-kit,
  broker-client,
  lib,
  local-models-engine,
  nodejs-slim,
  runCommand,
  util-linux,
}:
blood-kit.buildTool {
  pname = "local-models";
  directory = ./.;
  description = "Find, check and load the models stored on this machine";
  runtimeInputs = [ util-linux ];
  runtimeEnv.LOCAL_MODELS_ENGINE = lib.getExe local-models-engine;
  libraries = [ broker-client ];
  packages = [ "regex" ];
  tests = tool: {
    commands = local-models-engine.testedWith (lib.getExe tool);
    # The unwrapped program, so that a test can put its own engine in place.
    run =
      runCommand "local-models-run-tests"
        {
          nativeBuildInputs = [
            nodejs-slim
            util-linux
          ];
          LOCAL_MODELS = "${tool}/bin/.local-models-wrapped";
          BASH_PATH = lib.getExe bash;
        }
        ''
          node --test ${./test.mjs}
          touch "$out"
        '';
  };
}
