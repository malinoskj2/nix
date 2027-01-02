{
  blood-kit,
  nodejs-slim,
  runCommand,
  systemd,
}:
blood-kit.buildTool {
  pname = "orca-restart";
  directory = ./.;
  description = "Restart the desktop Orca from outside its process tree and wake the agents it interrupted";
  runtimeInputs = [ systemd ];
  tests = tool: {
    refusals =
      runCommand "orca-restart-refusal-tests"
        {
          nativeBuildInputs = [ nodejs-slim ];
          ORCA_RESTART = "${tool}/bin/orca-restart";
        }
        ''
          node --test ${./test.mjs}
          touch "$out"
        '';
  };
}
