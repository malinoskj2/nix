{
  config,
  lib,
  pkgs,
  ...
}:
let
  repo = "/home/jesse/nix";
  dir = "/run/host-switch";
  # Pushing here takes the host's credentials and passes the Betterleaks gate, so its main came
  # from the owner or Tohru, whatever a sandbox managed to write into the local repository.
  origin = "https://github.com/malinoskj2/nix.git";
  switch = pkgs.writeShellScript "host-switch-service" (
    builtins.readFile ../../pkgs/host-switch/service.sh
  );
in
{
  environment.systemPackages = [ pkgs.host-switch ];

  systemd.tmpfiles.rules = [
    "d ${dir} 0755 root root -"
    "d ${dir}/inbox 0700 jesse users -"
    "f ${dir}/client.lock 0644 root root -"
  ];

  systemd.paths.host-switch = {
    wantedBy = [ "multi-user.target" ];
    # Recheck for queued work when a switch finishes, including after client timeout.
    pathConfig.PathExists = "${dir}/inbox/request";
  };

  systemd.services.host-switch = {
    description = "Switch to the requested commit of main";
    path = [
      config.nix.package
      pkgs.bash
      pkgs.coreutils
      pkgs.git
      pkgs.util-linux
    ];
    # Activation would otherwise stop this unit while it is the one activating.
    restartIfChanged = false;
    stopIfChanged = false;
    serviceConfig = {
      Type = "oneshot";
      # The script limits its pre-activation commands. Let activation finish.
      TimeoutStartSec = "infinity";
      ExecStart = "${switch} ${
        lib.escapeShellArgs [
          dir
          repo
          origin
          config.networking.hostName
          (lib.getExe pkgs.git-repo-guard)
        ]
      }";
      StandardOutput = "journal";
      StandardError = "journal";
    };
  };
}
