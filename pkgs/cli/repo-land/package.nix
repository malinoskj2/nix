{
  bash,
  blood-kit,
  coreutils,
  findutils,
  gawk,
  git,
  git-repo-guard,
  gnugrep,
  gnused,
  landing-kit,
  runCommand,
  util-linux,
  writeShellApplication,
  writeShellScript,
}:

# git comes from the host's PATH, so the push goes through its Betterleaks hook.
let
  # Stays apart from the Blood version, so that a fault in that one can't keep its own fix from landing.
  repo-land-bash = writeShellApplication {
    name = "repo-land-bash";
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
    meta = {
      description = "The Bash version of repo-land, kept until the Blood one has proven itself";
      platforms = [ "x86_64-linux" ];
    };
  };

  landing =
    name: arguments:
    runCommand name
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
        bash ${./test.sh} ${arguments}
        touch "$out"
      '';

  repo-land = blood-kit.buildTool {
    pname = "repo-land";
    directory = ./.;
    description = "Land reviewed branches on a repository's main one at a time, refusing changed patches";
    libraries = [ landing-kit ];
    runtimeInputs = [
      bash
      coreutils
      git-repo-guard
      util-linux
    ];
    endsWithVerdict = true;
    tests = tool: {
      landing = landing "repo-land-tests" "${writeShellScript "repo-land-under-test" ''exec ${tool}/bin/.repo-land-wrapped "$@"''} no";
      bash = landing "repo-land-bash-tests" "${./repo-land.sh}";
    };
  };
in
repo-land.overrideAttrs (old: {
  passthru = old.passthru // {
    bash = repo-land-bash;
  };
  meta = old.meta // {
    platforms = [ "x86_64-linux" ];
  };
})
