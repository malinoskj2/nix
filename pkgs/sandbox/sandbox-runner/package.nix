{
  bash,
  blood-kit,
  broker-client,
  lib,
  nodejs-slim,
  runCommand,
}:
blood-kit.buildTool {
  pname = "sandbox-runner";
  directory = ./.;
  description = "Start disposable sibling sandboxes and Compose stacks through the host runner";
  libraries = [ broker-client ];
  tests = tool: {
    requests =
      runCommand "sandbox-runner-request-tests"
        {
          nativeBuildInputs = [ nodejs-slim ];
          SANDBOX_RUNNER = "${tool}/bin/sandbox-runner";
          TEST_BASH = lib.getExe bash;
        }
        ''
          node --test ${./test.mjs}
          touch "$out"
        '';
  };
}
