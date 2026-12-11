{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.below;
  # The module writes only these keys; below's other collectors are off by default,
  # and are pinned off here so an upstream default change can't turn them on.
  extraConfig = ''
    enable_gpu_stats = false
    enable_btrfs_stats = false
    enable_ethtool_stats = false
    enable_ksm_stats = false
    enable_resctrl_stats = false
    enable_tc_stats = false
  '';
in
{
  services.below = {
    enable = true;
    collect = {
      diskStats = false;
      ioStats = false;
      exitStats = false;
    };
    compression.enable = true;
    retention = {
      time = 3 * 24 * 60 * 60;
      size = 2 * 1024 * 1024 * 1024;
    };
  };

  environment.etc."below/below.conf".text = lib.mkAfter extraConfig;

  # The module has no interval option, so its command is restated with --interval-s.
  systemd.services.below = {
    restartTriggers = [ extraConfig ];
    serviceConfig.ExecStart = lib.mkForce [
      ""
      (lib.concatStringsSep " " [
        (lib.getExe pkgs.below)
        "record"
        "--interval-s 30"
        "--disable-disk-stat"
        "--disable-exitstats"
        "--compress"
        "--store-size-limit ${toString cfg.retention.size}"
        "--retain-for-s ${toString cfg.retention.time}"
      ])
    ];
  };
}
