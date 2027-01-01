{
  blood-kit,
  nodejs-slim,
  runCommand,
}:
blood-kit.buildTool {
  pname = "agent-job";
  directory = ./.;
  description = "Run a detached command and wait for it from anywhere in the sandbox";
  tests = tool: {
    jobs =
      runCommand "agent-job-tests-jobs"
        {
          nativeBuildInputs = [ nodejs-slim ];
          AGENT_JOB = "${tool}/bin/agent-job";
        }
        ''
          node --test ${./test.mjs}
          touch "$out"
        '';
  };
}
