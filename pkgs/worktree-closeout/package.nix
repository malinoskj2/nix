{
  coreutils,
  diffutils,
  findutils,
  git,
  gnugrep,
  gnused,
  jq,
  orca-json,
  writeShellApplication,
}:

writeShellApplication {
  name = "worktree-closeout";
  runtimeInputs = [
    coreutils
    diffutils
    findutils
    git
    gnugrep
    gnused
    jq
    orca-json
  ];
  text = builtins.readFile ./idle.sh + builtins.readFile ./worktree-closeout.sh;
  meta.description = "Preserve a merged Orca worktree's .tmp and untracked files, then remove it";
}
