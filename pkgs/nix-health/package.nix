{
  bash,
  coreutils,
  findutils,
  gawk,
  jq,
  lib,
  main-checkout-report,
  nodejs-slim,
  runCommand,
  systemd,
  writeShellApplication,
}:

writeShellApplication {
  name = "nix-health";
  runtimeInputs = [
    coreutils
    findutils
    gawk
    jq
    main-checkout-report
    systemd
  ];
  text = builtins.readFile ./nix-health.sh;
  passthru.tests.sweep =
    runCommand "nix-health-tests"
      {
        nativeBuildInputs = [
          coreutils
          findutils
          gawk
          jq
          nodejs-slim
        ];
      }
      ''
        TEST_BASH=${bash}/bin/bash node ${./test.mjs} ${./nix-health.sh}
        touch "$out"
      '';
  meta = {
    description = "Report unmanaged user persistence, failed units, low disk, stuck Orca workers, stale workspaces and dirty main checkouts";
    platforms = lib.platforms.linux;
  };
}
