{
  bash,
  coreutils,
  diffutils,
  findutils,
  git,
  glibc,
  gnugrep,
  gnused,
  jq,
  nodejs-slim,
  orca-json,
  runCommand,
  writeShellApplication,
}:

writeShellApplication {
  name = "worktree-closeout";
  runtimeInputs = [
    coreutils
    diffutils
    findutils
    git
    glibc.bin
    gnugrep
    gnused
    jq
    nodejs-slim
    orca-json
  ];
  runtimeEnv.WORKTREE_CLOSEOUT_PROC_SCAN = "${./scan-proc.mjs}";
  text = builtins.readFile ./worktree-closeout.sh;
  passthru.tests.closeout =
    runCommand "worktree-closeout-tests"
      {
        nativeBuildInputs = [
          bash
          coreutils
          diffutils
          findutils
          git
          glibc.bin
          gnugrep
          gnused
          jq
          nodejs-slim
        ];
      }
      ''
        TEST_BASH=${bash}/bin/bash node ${./test.mjs} ${./worktree-closeout.sh} ${./scan-proc.mjs}
        touch "$out"
      '';
  meta.description = "Preserve a merged Orca worktree's .tmp and untracked files, then remove it";
}
