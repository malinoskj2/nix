{
  blood-kit,
  nodejs-slim,
  runCommand,
}:
blood-kit.buildTool {
  pname = "agent-timings";
  directory = ./.;
  description = "Report tool, job and worker latency from agent session logs";
  tests = tool: {
    reports =
      runCommand "agent-timings-report-tests"
        {
          nativeBuildInputs = [ nodejs-slim ];
          AGENT_TIMINGS = "${tool}/bin/agent-timings";
        }
        ''
          node --test ${./test.mjs}
          touch "$out"
        '';
  };
}
