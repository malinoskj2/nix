{
  bash,
  blood-kit,
  coreutils,
  git,
  lib,
  procps,
  runCommand,
  util-linux,
}:

let
  safe-git = blood-kit.buildTool {
    pname = "safe-git";
    directory = ./.;
    description = "Run git in a checkout a sandbox can write, without running anything the checkout configures";
    runtimeInputs = [ coreutils ];
  };
in
safe-git.overrideAttrs (old: {
  postInstall = ''
    wrapProgram "$out/bin/safe-git" --set-default SAFE_GIT_REAL ${lib.getExe git}
  '';
  passthru = old.passthru // {
    plant = ./plant.sh;
    tests = old.passthru.tests // {
      # The unwrapped program, so the tests can put their own git in its place.
      safe-git =
        runCommand "safe-git-tests"
          {
            nativeBuildInputs = [
              bash
              coreutils
              git
              procps
              util-linux
            ];
          }
          ''
            export HOME=$PWD
            bash ${./test.sh} ${safe-git}/bin/.safe-git-wrapped ${./plant.sh}
            touch "$out"
          '';
    };
  };
})
