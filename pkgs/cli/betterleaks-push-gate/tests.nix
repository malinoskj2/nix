{
  betterleaks,
  config,
  coreutils,
  findutils,
  git,
  git-lfs,
  gnugrep,
  runCommand,
  writeShellApplication,
}:
let
  text = builtins.replaceStrings [ "@config@" ] [ "${config}" ] (builtins.readFile ./pre-push.sh);
  baseInputs = [
    betterleaks
    coreutils
    findutils
    git
    gnugrep
  ];
  gate = writeShellApplication {
    name = "betterleaks-pre-push";
    runtimeInputs = baseInputs ++ [ git-lfs ];
    inherit text;
  };
  gateNoLfs = writeShellApplication {
    name = "betterleaks-pre-push-no-lfs";
    runtimeInputs = baseInputs;
    inherit text;
  };
in
runCommand "betterleaks-allowlist-tests"
  {
    nativeBuildInputs = [
      gate
      gateNoLfs
      git
      git-lfs
    ];
  }
  ''
    bash ${./allowlist-test.sh}
    touch "$out"
  ''
