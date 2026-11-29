{
  jq,
  orca-json,
  worktree-closeout,
  writeShellApplication,
}:
writeShellApplication {
  name = "item-close";
  runtimeInputs = [
    jq
    orca-json
    worktree-closeout
  ];
  text = builtins.readFile ./item-close.sh;
}
