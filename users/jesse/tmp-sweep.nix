{ config, pkgs, ... }:
{
  home.packages = [ pkgs.tmp-sweep ];

  systemd.user.services.tmp-sweep = {
    Unit.Description = "Clean and archive stale .tmp files in Orca worktrees and projects";
    Service = {
      Type = "oneshot";
      Environment = "ORCA_CLI_COMMAND=${config.home.profileDirectory}/bin/orca-ide";
      ExecStart = "${pkgs.tmp-sweep}/bin/tmp-sweep --yes";
      Nice = 10;
      IOSchedulingClass = "idle";
    };
  };

  systemd.user.timers.tmp-sweep = {
    Unit.Description = "Weekly .tmp cleanup and archive";
    Timer = {
      OnCalendar = "Sun 05:00";
      Persistent = true;
    };
    Install.WantedBy = [ "timers.target" ];
  };
}
