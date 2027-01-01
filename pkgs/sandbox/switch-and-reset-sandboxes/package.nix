{
  coreutils,
  docker,
  gawk,
  lib,
  nh,
  python3,
  runCommand,
  switch-and-reset-sandboxes,
  systemd,
  writeShellApplication,
}:

writeShellApplication {
  name = "switch-and-reset-sandboxes";
  runtimeInputs = [
    coreutils
    docker
    gawk
    nh
    systemd
  ];
  text = builtins.readFile ./switch-and-reset-sandboxes.sh;
  passthru.tests.unit =
    runCommand "switch-and-reset-sandboxes-tests"
      {
        nativeBuildInputs = [
          gawk
          python3
        ];
      }
      ''
        # The installed script puts the real programs first on PATH.
        grep -v '^export PATH=' ${lib.getExe switch-and-reset-sandboxes} >script
        SWITCH_AND_RESET_SANDBOXES="bash $PWD/script" python3 -B ${./test-switch-and-reset-sandboxes.py} -v
        touch "$out"
      '';
  meta = {
    description = "Rebuild NixOS with an optional reset of active agent sandboxes";
    platforms = lib.platforms.linux;
  };
}
