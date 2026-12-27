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
  rsync,
  runCommand,
  safe-git,
  util-linux,
  writeShellApplication,
}:

writeShellApplication {
  name = "worktree-closeout";
  runtimeInputs = [
    coreutils
    diffutils
    findutils
    glibc.bin
    gnugrep
    gnused
    jq
    nodejs-slim
    orca-json
    rsync
    safe-git
    util-linux
  ];
  runtimeEnv.WORKTREE_CLOSEOUT_PROC_SCAN = "${./scan-proc.mjs}";
  runtimeEnv.WORKTREE_CLOSEOUT_WORKERS = "${./check-workers.mjs}";
  runtimeEnv.WORKTREE_CLOSEOUT_ARCHIVE = "${./archive.mjs}";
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
          rsync
          util-linux
        ];
      }
      ''
        ulimit -v 4194304
        TEST_BASH=${bash}/bin/bash node ${./test.mjs} ${./worktree-closeout.sh} ${./scan-proc.mjs} ${../safe-git/safe-git.sh} ${safe-git.plant} ${./check-workers.mjs} ${./archive.mjs} ${../item-close/item-close.sh} ${../item-close/retry.sh} ${../mcp-lazy/mcp-lazy.mjs}
        touch "$out"
      '';
  meta.description = "Preserve a merged Orca worktree's .tmp and untracked files, then remove it";
}
