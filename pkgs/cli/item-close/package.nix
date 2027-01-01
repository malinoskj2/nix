{
  bash,
  blood-kit,
  coreutils,
  jq,
  lib,
  nodejs-slim,
  orca-json,
  runCommand,
  worktree-closeout,
}:

let
  item-close = blood-kit.buildTool {
    pname = "item-close";
    directory = ./.;
    description = "Mark a bot item done in Orca and close out the worktree of its landed work";
    runtimeInputs = [
      coreutils
      orca-json
      worktree-closeout
    ];
  };
in
item-close.overrideAttrs (old: {
  passthru.tests = old.passthru.tests // {
    # The unwrapped program, so the tests can put their own orca-json and worktree-closeout first on PATH.
    landing =
      runCommand "item-close-tests"
        {
          nativeBuildInputs = [
            coreutils
            jq
            nodejs-slim
          ];
        }
        ''
          TEST_BASH=${lib.getExe bash} node ${./test.mjs} ${item-close}/bin/.item-close-wrapped
          touch "$out"
        '';
  };
})
