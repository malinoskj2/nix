{
  betterleaks,
  config,
  git,
  runCommand,
  writeShellApplication,
}:
let
  gate = writeShellApplication {
    name = "betterleaks-pre-push";
    runtimeInputs = [
      betterleaks
      git
    ];
    text = builtins.replaceStrings [ "@config@" ] [ "${config}" ] (builtins.readFile ./pre-push.sh);
  };
in
runCommand "betterleaks-allowlist-tests"
  {
    nativeBuildInputs = [
      gate
      git
    ];
  }
  ''
    bash ${./allowlist-test.sh}
    touch "$out"
  ''
