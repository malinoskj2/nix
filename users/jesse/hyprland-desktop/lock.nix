{
  config,
  lib,
  osConfig,
  ...
}:
let
  hyprctl = lib.getExe' osConfig.programs.hyprland.package "hyprctl";
  # Under a Lua config, `hyprctl dispatch` takes an `hl.dsp` expression.
  dpms = action: "${hyprctl} dispatch 'hl.dsp.dpms({ action = \"${action}\" })'";
  lock = config.programs.tohru.lock.command;

  # Runs only while the session is locked, so the unlocked session keeps its own, longer timeouts.
  whileLocked = command: "${lock} --running && ${command}";
in
{
  # Lock after 30 minutes, screens off a minute into a lock, and suspend after 2 hours, or
  # 90 minutes into a lock. Video players and systemd-inhibit hold it off.
  services.hypridle = {
    enable = true;
    settings = {
      general = {
        # tohru-lock sets logind's LockedHint itself, and asking again while locked does nothing.
        lock_cmd = lock;
        before_sleep_cmd = "loginctl lock-session";
        after_sleep_cmd = dpms "on";
        # Suspend waits for the lock surface, so the session never wakes unlocked.
        inhibit_sleep = 3;
      };
      listener = [
        {
          timeout = 60;
          on-timeout = whileLocked (dpms "off");
          on-resume = dpms "on";
        }
        {
          timeout = 1800;
          on-timeout = "loginctl lock-session";
        }
        {
          timeout = 1860;
          on-timeout = dpms "off";
          on-resume = dpms "on";
        }
        {
          timeout = 5400;
          on-timeout = whileLocked "systemctl suspend";
        }
        {
          timeout = 7200;
          on-timeout = "systemctl suspend";
        }
      ];
    };
  };
}
