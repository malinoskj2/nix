{
  bash,
  coreutils,
  jq,
  orca-json,
  util-linux,
  worktree-closeout,
  writeShellApplication,
}:
writeShellApplication {
  name = "item-close";
  runtimeInputs = [
    bash
    coreutils
    jq
    orca-json
    util-linux
    worktree-closeout
  ];
  runtimeEnv.ITEM_CLOSE_RETRY = "${./retry.sh}";
  text = builtins.readFile ./item-close.sh;
}
