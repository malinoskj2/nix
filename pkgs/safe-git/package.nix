{
  bash,
  coreutils,
  git,
  lib,
  runCommand,
  util-linux,
  writeShellApplication,
}:

let
  safe-git = writeShellApplication {
    name = "safe-git";
    runtimeInputs = [ coreutils ];
    text = builtins.replaceStrings [ "@git@" ] [ (lib.getExe git) ] (builtins.readFile ./safe-git.sh);
    passthru = {
      plant = ./plant.sh;
      tests.safe-git =
        runCommand "safe-git-tests"
          {
            nativeBuildInputs = [
              bash
              coreutils
              git
              util-linux
            ];
          }
          ''
            export HOME=$PWD
            bash ${./test.sh} ${./safe-git.sh} ${./plant.sh}
            touch "$out"
          '';
    };
    meta = {
      description = "Run git in a checkout a sandbox can write, without running anything the checkout configures";
      platforms = lib.platforms.linux;
    };
  };
in
safe-git
