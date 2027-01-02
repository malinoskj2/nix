{
  bash,
  blood-kit,
  coreutils,
  gawk,
  git,
  git-repo-guard,
  gnugrep,
  gnused,
  host-switch,
  jq,
  landing-kit,
  lib,
  linkFarm,
  runCommand,
  util-linux,
  writeShellApplication,
  writeShellScript,
}:

# git and nix come from the host's PATH, so the push goes through its git wrapper and
# Betterleaks hook, and nix matches the daemon.
let
  runtimeEnv.NIX_LAND_STRUCTURE = "${./structure.nix}";

  # Stays apart from the Blood version, so that a fault in that one can't keep its own fix from landing.
  nix-land-bash = writeShellApplication {
    name = "nix-land-bash";
    runtimeInputs = [
      coreutils
      gawk
      git-repo-guard
      gnugrep
      gnused
      (linkFarm "host-switch-in-bash" { "bin/host-switch" = lib.getExe host-switch.bash; })
      jq
      util-linux
    ];
    inherit runtimeEnv;
    text = builtins.readFile ./build-budget.sh + builtins.readFile ./nix-land.sh;
    meta = {
      description = "The Bash version of nix-land, kept until the Blood one has proven itself";
      platforms = [ "x86_64-linux" ];
    };
  };

  landing =
    name: script:
    runCommand name
      {
        nativeBuildInputs = [
          bash
          coreutils
          gawk
          git
          git-repo-guard
          gnugrep
          gnused
          jq
          util-linux
        ];
      }
      ''
        bash ${./test.sh} ${script}
        touch "$out"
      '';

  nix-land = blood-kit.buildTool {
    pname = "nix-land";
    directory = ./.;
    description = "Merge a branch into the nix repository's main, check it, push it and switch home";
    libraries = [ landing-kit ];
    runtimeInputs = [
      coreutils
      git-repo-guard
      host-switch
    ];
    inherit runtimeEnv;
    endsWithVerdict = true;
    tests = tool: {
      landing = landing "nix-land-tests" (
        writeShellScript "nix-land-under-test" ''exec ${tool}/bin/.nix-land-wrapped "$@"''
      );
      bash = landing "nix-land-bash-tests" (
        runCommand "nix-land-combined.sh" { } "cat ${./build-budget.sh} ${./nix-land.sh} >$out"
      );
    };
  };
in
nix-land.overrideAttrs (old: {
  passthru = old.passthru // {
    bash = nix-land-bash;
  };
  meta = old.meta // {
    platforms = [ "x86_64-linux" ];
  };
})
