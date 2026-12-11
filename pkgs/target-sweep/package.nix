{
  bash,
  coreutils,
  findutils,
  git,
  gnused,
  jq,
  nodejs-slim,
  runCommand,
  writeShellApplication,
}:

writeShellApplication {
  name = "target-sweep";
  runtimeInputs = [
    coreutils
    findutils
    git
    gnused
    jq
  ];
  text = builtins.readFile ./target-sweep.sh;
  passthru.tests.sweep =
    runCommand "target-sweep-tests"
      {
        nativeBuildInputs = [
          coreutils
          findutils
          git
          gnused
          jq
          nodejs-slim
        ];
      }
      ''
        TEST_BASH=${bash}/bin/bash node ${./test.mjs} ${./target-sweep.sh}
        touch "$out"
      '';
  meta.description = "Remove Cargo target directories of Orca worktrees idle for two weeks";
}
