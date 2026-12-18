{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.below;
  interval = 1;
  retention = 7 * 24 * 60 * 60;
  node = lib.getExe pkgs.nodejs-slim;
  helpers = builtins.path {
    name = "below-monitoring";
    path = ./below;
  };
  localStore = cfg.dirs.store;
  sensors = "/var/lib/below-sensors";
  collectorConfig = ''
    enable_ethtool_stats = true
    enable_tc_stats = true
  '';
  unprivileged = {
    User = "jesse";
    UMask = "0077";
    NoNewPrivileges = true;
    ProtectHome = true;
    ProtectSystem = "full";
    PrivateTmp = true;
  };
in
{
  services.below = {
    enable = true;
    dirs.store = "/var/log/below/store";
    collect = {
      diskStats = true;
      ioStats = true;
      exitStats = true;
    };
    compression.enable = true;
    retention = {
      time = retention;
      size = 32 * 1024 * 1024 * 1024;
    };
  };

  environment.etc."below/below.conf".text = lib.mkAfter collectorConfig;
  systemd.services.below = {
    restartTriggers = [ collectorConfig ];
    serviceConfig = {
      RuntimeDirectory = "below-record";
      Restart = "on-failure";
      RestartSec = "5s";
      ExecStart = lib.mkForce [
        ""
        (lib.concatStringsSep " " (
          [
            node
            "${./below/record.mjs}"
            (lib.getExe pkgs.below)
            "/etc/below/below.conf"
            "record"
            "--interval-s ${toString interval}"
            "--retain-for-s ${toString cfg.retention.time}"
            "--store-size-limit ${toString cfg.retention.size}"
          ]
          ++ lib.optional cfg.collect.ioStats "--collect-io-stat"
          ++ lib.optional (!cfg.collect.diskStats) "--disable-disk-stat"
          ++ lib.optional (!cfg.collect.exitStats) "--disable-exitstats"
          ++ lib.optional cfg.compression.enable "--compress"
        ))
      ];
    };
  };

  systemd.services.below-sensors = {
    description = "Sample GPU, CPU and DIMM telemetry for Below";
    # Allow one start per second plus headroom for a manual sample or restart.
    startLimitIntervalSec = 10;
    startLimitBurst = 15;
    serviceConfig = unprivileged // {
      Type = "oneshot";
      ProtectSystem = "strict";
      StateDirectory = "below-sensors";
      StateDirectoryMode = "0700";
      TimeoutStartSec = "4s";
      ExecStart = "${node} ${helpers}/sensors.mjs ${sensors} ${config.hardware.nvidia.package.bin}/bin/nvidia-smi ${toString retention}";
    };
  };
  systemd.timers.below-sensors = {
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnBootSec = "10s";
      OnUnitActiveSec = "${toString interval}s";
      AccuracySec = "50ms";
    };
  };

  systemd.services.below-mirror = {
    description = "Mirror Below shards and sensor history to media";
    # A hard NFS mount can block this unit. The record and sensor units have
    # no dependencies on it or on the media automount.
    serviceConfig = unprivileged // {
      Type = "oneshot";
      StateDirectory = "below-mirror";
      StateDirectoryMode = "0700";
      ReadOnlyPaths = [
        "-${localStore}"
        "-${sensors}"
      ];
      TimeoutStartSec = "45s";
      ExecStart = "${node} ${helpers}/mirror.mjs ${localStore} ${sensors} /var/lib/below-mirror ${toString retention}";
    };
  };
  systemd.timers.below-mirror = {
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnBootSec = "20s";
      OnUnitInactiveSec = "2s";
      AccuracySec = "50ms";
    };
  };
}
