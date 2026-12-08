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
      Unit = {
        Description = "Inspect GPU reservations without changing scheduler state";
        OnFailure = [ "gpu-watch-failure.service" ];
      };
      Service = {
        Type = "oneshot";
        ExecStart = lib.getExe pkgs.gpu-watch;
        Environment = "ORCA_CLI_COMMAND=${config.home.profileDirectory}/bin/orca-ide";
        StateDirectory = "gpu-watch";
        UMask = "0077";
        TimeoutStartSec = 90;
        TimeoutStopSec = 10;
        NoNewPrivileges = true;
        Nice = 10;
      };
    };
    systemd.user.services.gpu-watch-failure = {
      Unit.Description = "Report failed or timed-out GPU watch checks independently";
      Service = {
        Type = "oneshot";
        ExecStart = "${lib.getExe pkgs.gpu-watch} --report-failure";
        Environment = [
          "ORCA_CLI_COMMAND=${config.home.profileDirectory}/bin/orca-ide"
          "GPU_WATCH_NOTIFY_SEND=${lib.getExe pkgs.libnotify}"
        ];
        StateDirectory = "gpu-watch-failure";
        UMask = "0077";
        TimeoutStartSec = 45;
        TimeoutStopSec = 10;
        NoNewPrivileges = true;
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
