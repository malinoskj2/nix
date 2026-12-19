{
  bash,
  coreutils,
  gawk,
  git,
  git-repo-guard,
  gnugrep,
  gnused,
  host-switch,
  jq,
  path,
  replaceVars,
  runCommand,
  rust-lints,
  util-linux,
  writeShellApplication,
}:

# git and nix come from the host's PATH, so the push goes through its git wrapper and
# Betterleaks hook, and nix matches the daemon. rust-lints only runs inside lint.nix's build.
writeShellApplication {
  name = "nix-land";
  runtimeInputs = [
    coreutils
    gawk
    git-repo-guard
    gnugrep
    gnused
    host-switch
    jq
    util-linux
  ];
  runtimeEnv = {
    NIX_LAND_LINT = replaceVars ./lint.nix {
      nixpkgs = path;
      rustLints = rust-lints;
    };
    NIX_LAND_STRUCTURE = "${./structure.nix}";
  };
  text = builtins.readFile ./build-budget.sh + builtins.readFile ./nix-land.sh;
  passthru.tests.landing =
    runCommand "nix-land-tests"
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
        cat ${./build-budget.sh} ${./nix-land.sh} > nix-land-combined.sh
        bash ${./test.sh} "$PWD/nix-land-combined.sh"
        touch "$out"
      '';
  meta = {
    description = "Merge a branch into the nix repository's main, check it, push it and switch home";
    platforms = [ "x86_64-linux" ];
  };
}
