{
  bash,
  coreutils,
  findutils,
  gawk,
  git,
  git-repo-guard,
  gnugrep,
  gnused,
  runCommand,
  util-linux,
  writeShellApplication,
}:

# git comes from the host's PATH, so the push goes through its Betterleaks hook.
writeShellApplication {
  name = "repo-land";
  runtimeInputs = [
    coreutils
    findutils
    gawk
    git-repo-guard
    gnugrep
    gnused
    util-linux
  ];
  text = builtins.readFile ./repo-land.sh;
  passthru.tests.landing =
    runCommand "repo-land-tests"
      {
        nativeBuildInputs = [
          bash
          coreutils
          findutils
          gawk
          git
          git-repo-guard
          gnugrep
          gnused
          util-linux
        ];
      }
      ''
        bash ${./test.sh} ${./repo-land.sh}
        touch "$out"
      '';
  meta = {
    description = "Land reviewed branches on a repository's main one at a time, refusing changed patches";
    platforms = [ "x86_64-linux" ];
  };
}
