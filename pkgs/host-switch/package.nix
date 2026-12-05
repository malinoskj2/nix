{
  bash,
  coreutils,
  git,
  gnugrep,
  gnused,
  runCommand,
  util-linux,
  writeShellApplication,
}:

writeShellApplication {
  name = "host-switch";
  runtimeInputs = [
    coreutils
    git
    util-linux
  ];
  text = builtins.readFile ./host-switch.sh;
  passthru.tests.protocol =
    runCommand "host-switch-tests"
      {
        nativeBuildInputs = [
          bash
          coreutils
          git
          gnugrep
          gnused
          util-linux
        ];
      }
      ''
        bash ${./.}/test.sh
        touch "$out"
      '';
  meta = {
    description = "Ask home's host-switch service to build and activate main's head commit";
    platforms = [ "x86_64-linux" ];
  };
}
