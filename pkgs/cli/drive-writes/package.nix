{
  bash,
  coreutils,
  diffutils,
  jq,
  runCommand,
  smartmontools,
  writeShellApplication,
}:

writeShellApplication {
  name = "drive-writes";
  runtimeInputs = [
    coreutils
    jq
    smartmontools
  ];
  text = builtins.readFile ./drive-writes.sh + "\nlist_drives /sys /dev";
  passthru.tests.drives =
    runCommand "drive-writes-tests"
      {
        nativeBuildInputs = [
          bash
          coreutils
          diffutils
          jq
        ];
      }
      ''
        bash ${./test.sh} ${./drive-writes.sh}
        touch "$out"
      '';
  meta.description = "Show lifetime host writes in decimal TB per local drive";
}
