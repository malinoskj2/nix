{
  bash,
  blood-kit,
  coreutils,
  diffutils,
  findutils,
  git,
  glibc,
  item-close,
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
  zword,
}:

let
  worktree-closeout = blood-kit.buildTool {
    pname = "worktree-closeout";
    directory = ./.;
    description = "Preserve a merged Orca worktree's .tmp and untracked files, then remove it";
    runtimeInputs = [
      coreutils
      diffutils
      findutils
      glibc.bin
      orca-json
      rsync
      safe-git
    ];
  };
in
worktree-closeout.overrideAttrs (old: {
  passthru.tests = old.passthru.tests // {
    # The unwrapped program, so the tests can put their own orca-json and safe-git first on PATH.
    closeout =
      runCommand "worktree-closeout-tests"
        {
          nativeBuildInputs = [
            bash
            coreutils
            diffutils
            findutils
            git
            glibc.bin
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
          TEST_BASH=${lib.getExe bash} node ${./test.mjs} ${worktree-closeout}/bin/.worktree-closeout-wrapped ${lib.getExe safe-git} ${safe-git.plant} ${item-close}/bin/.item-close-wrapped ${lib.getExe mcp-lazy}
          touch "$out"
        '';
  };
})
