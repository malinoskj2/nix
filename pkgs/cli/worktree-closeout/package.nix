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
  lib,
  mcp-lazy,
  nodejs-slim,
  orca-json,
  rsync,
  runCommand,
  safe-git,
  stdenv,
  util-linux,
  writeShellApplication,
  zword,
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
        ]
        ++ lib.optional (stdenv.hostPlatform.system == "x86_64-linux") zword;
      }
      ''
        ulimit -v 4194304
        node ${../../mcp/mcp-lazy/test.mjs} ${lib.getExe mcp-lazy}
        TEST_BASH=${bash}/bin/bash node ${./test.mjs} ${./worktree-closeout.sh} ${./scan-proc.mjs} ${../safe-git/safe-git.sh} ${safe-git.plant} ${./check-workers.mjs} ${./archive.mjs} ${../item-close/item-close.sh} ${../item-close/retry.sh} ${lib.getExe mcp-lazy}
        touch "$out"
      '';
  meta.description = "Preserve a merged Orca worktree's .tmp and untracked files, then remove it";
}
