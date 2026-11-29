{
  config,
  lib,
  pkgs,
  ...
}:
let
  mount = "/mnt/media3";
  directory = "${mount}/.media-inspect";
in
{
  systemd.services.media-inspect-directory = {
    unitConfig = {
      RequiresMountsFor = [ mount ];
      ConditionPathIsMountPoint = mount;
    };
    serviceConfig = {
      Type = "oneshot";
      ExecStart = "${lib.getExe' pkgs.coreutils "install"} -d -m 0755 -o root -g root ${directory}";
    };
  };

  systemd.services.media-inspect = {
    description = "Publish redacted Docker diagnostics for agent sandboxes";
    requires = [ "media-inspect-directory.service" ];
    after = [
      "media-inspect-directory.service"
      "docker.service"
    ];
    unitConfig = {
      RequiresMountsFor = [ mount ];
      ConditionPathIsMountPoint = mount;
    };
    serviceConfig = {
      Type = "oneshot";
      TimeoutStartSec = 45;
      ExecStart = "${lib.getExe pkgs.media-inspect.collector} ${lib.getExe config.virtualisation.docker.package} ${directory}";
      NoNewPrivileges = true;
      ProtectSystem = "strict";
      ReadWritePaths = [ directory ];
      ProtectHome = true;
      PrivateDevices = true;
      PrivateNetwork = true;
      PrivateTmp = true;
      RestrictAddressFamilies = [ "AF_UNIX" ];
      CapabilityBoundingSet = "";
    };
  };

  systemd.timers.media-inspect = {
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnBootSec = "15s";
      OnUnitInactiveSec = "1min";
      AccuracySec = "5s";
    };
  };
}
