{
  bash,
  blood-kit,
  coreutils,
  findutils,
  git,
  nodejs-slim,
  orca-json,
  runCommand,
}:

let
  runtimeInputs = [
    coreutils
    findutils
    orca-json
  ];
  target-sweep = blood-kit.buildTool {
    pname = "target-sweep";
    directory = ./.;
    description = "Remove Cargo target directories of Orca worktrees idle for two weeks";
    inherit runtimeInputs;
  };
in
target-sweep.overrideAttrs (old: {
  passthru.tests = old.passthru.tests // {
    # The unwrapped program, so the tests can put their own du and Orca first on PATH.
    sweep =
      runCommand "target-sweep-tests"
        {
          nativeBuildInputs = runtimeInputs ++ [
            bash
            git
            nodejs-slim
          ];
        }
        ''
          ulimit -v 4194304
          TEST_BASH=${bash}/bin/bash node ${./test.mjs} ${target-sweep}/bin/.target-sweep-wrapped
          touch "$out"
        '';
  };
})
