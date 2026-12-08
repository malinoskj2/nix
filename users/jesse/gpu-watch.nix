{
  config,
  lib,
  pkgs,
  ...
}:
{
  options.services.gpu-watch.enable = lib.mkEnableOption "read-only GPU progress checks and actionable Orca alerts";

  config = lib.mkIf config.services.gpu-watch.enable {
    home.packages = [ pkgs.gpu-watch ];
    systemd.user.services.gpu-watch = {
      Unit.Description = "Inspect GPU reservations without changing scheduler state";
      Service = {
        Type = "oneshot";
        ExecStart = lib.getExe pkgs.gpu-watch;
        Environment = "ORCA_CLI_COMMAND=${config.home.profileDirectory}/bin/orca-ide";
        StateDirectory = "gpu-watch";
        UMask = "0077";
        TimeoutStartSec = 90;
        NoNewPrivileges = true;
        Nice = 10;
      };
    };
    systemd.user.timers.gpu-watch = {
      Unit.Description = "Check GPU progress every fifteen minutes";
      Timer = {
        OnCalendar = "*:0/15";
        Persistent = true;
        AccuracySec = "30s";
      };
      Install.WantedBy = [ "timers.target" ];
    };
  };
}
