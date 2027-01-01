{ config, pkgs, ... }:
{
  systemd.user.services.target-sweep = {
    Unit = {
      Description = "Remove Cargo target directories of idle Orca worktrees";
      # Orca is often not up yet when the timer catches up after boot: retry
      # every half hour. Each run also waits five minutes for Orca, so the 24
      # starts a day, timer starts included, last about 14 hours before the
      # unit fails.
      StartLimitIntervalSec = "1d";
      StartLimitBurst = 24;
    };
    Service = {
      Type = "oneshot";
      Environment = "ORCA_CLI_COMMAND=${config.home.profileDirectory}/bin/orca-ide";
      ExecStart = "${pkgs.target-sweep}/bin/target-sweep --yes";
      Restart = "on-failure";
      RestartSec = "30min";
      RestartPreventExitStatus = "1 2";
      TimeoutStartSec = "3h";
      MemoryMax = "1G";
      Nice = 10;
      IOSchedulingClass = "idle";
    };
  };

  systemd.user.timers.target-sweep = {
    Unit.Description = "Weekly sweep of idle worktrees' Cargo targets";
    Timer = {
      OnCalendar = "Sun 04:30";
      Persistent = true;
    };
    Install.WantedBy = [ "timers.target" ];
  };
}
