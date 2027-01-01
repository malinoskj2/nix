{
  bash,
  blood-kit,
  coreutils,
  disks ? [
    "/"
    "/home"
  ],
  lib,
  main-checkout-report,
  nodejs-slim,
  orca-json,
  runCommand,
  systemd,
}:

let
  nix-health = blood-kit.buildTool {
    pname = "nix-health";
    directory = ./.;
    description = "Report unmanaged user persistence, failed units, low disk, stuck Orca workers, stale workspaces and dirty main checkouts";
    runtimeInputs = [
      coreutils
      main-checkout-report
      orca-json
      systemd
    ];
  };
in
nix-health.overrideAttrs (old: {
  postInstall = ''
    wrapProgram "$out/bin/nix-health" --set-default NIX_HEALTH_DISKS ${lib.escapeShellArg (lib.concatStringsSep ":" disks)}
  '';
  passthru.tests = old.passthru.tests // {
    # The unwrapped program, so the tests can put their own systemctl and df first on PATH.
    sweep =
      runCommand "nix-health-tests"
        {
          nativeBuildInputs = [
            coreutils
            nodejs-slim
            orca-json
          ];
        }
        ''
          TEST_BASH=${bash}/bin/bash node ${./test.mjs} ${nix-health}/bin/.nix-health-wrapped
          touch "$out"
        '';
  };
})
