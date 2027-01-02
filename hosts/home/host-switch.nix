{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.hostSwitch;
  repo = config.programs.nh.flake;
  dir = "/run/host-switch";
  stateDir = "/var/lib/host-switch";
  # No sandbox mounts anything under /var/lib, so only the host can write this copy.
  sourceRepo = "${stateDir}/nix.git";
  # Pushing here takes the host's credentials and passes the Betterleaks gate, so its main came
  # from the owner or Tohru, whatever a sandbox managed to write into the local repository.
  origin = "https://github.com/malinoskj2/nix.git";
  switch = pkgs.writeShellScript "host-switch-service" (
    builtins.readFile ../../pkgs/services/nix-land/build-budget.sh
    + builtins.readFile ../../pkgs/services/host-switch/service.sh
  );
in
{
  options.services.hostSwitch.buildTimeout = lib.mkOption {
    type = lib.types.ints.positive;
    default = 3 * 60 * 60;
    description = "Maximum duration of the host-switch build in seconds.";
  };

  config = {
    environment.systemPackages = [
      pkgs.host-switch
      pkgs.host-switch.bash
    ];
    environment.etc."host-switch/client-timeout".text = "${toString (cfg.buildTimeout + 15 * 60)}\n";
    environment.etc."host-switch/expected-derivation-v1".text = "1\n";

    systemd.tmpfiles.rules = [
      "d ${dir} 0755 root root -"
      "d ${dir}/inbox 0700 jesse users -"
      "f ${dir}/client.lock 0644 root root -"
      "d ${stateDir} 0755 root root -"
      "d ${sourceRepo} 0700 jesse users -"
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
        pkgs.gawk
        pkgs.git
        pkgs.gnugrep
        # Nix fetches the private tohru-assistant input over SSH.
        config.programs.ssh.package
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
            (toString cfg.buildTimeout)
            pkgs.stdenv.hostPlatform.system
            sourceRepo
          ]
        }";
        StandardOutput = "journal";
        StandardError = "journal";
      };
    };
  };
}
