{
  git,
  gnused,
  jq,
  writeShellApplication,
  xdg-utils,
}:

writeShellApplication {
  # The attribute is git-open-branch because nixpkgs already has an unrelated git-open package.
  name = "git-open";
  runtimeInputs = [
    git
    gnused
    jq
    xdg-utils
  ];
  text = builtins.readFile ./git-open-branch.sh;
  meta.description = "Open the origin remote's web page for the current branch";
}
