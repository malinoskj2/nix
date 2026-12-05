{ lib, pkgs, ... }:
let
  disk = "/mnt/media3";
  dataDir = "${disk}/backups/restic";
  repository = "${dataDir}/home";
  htpasswd = "/var/lib/restic-rest-server/htpasswd";
  pruneKeyFile = "/secret/restic-home-prune.password";
  port = 8470;
  lanInterface = "enp4s0";
  client = "192.168.1.131";
  rule = "-i ${lanInterface} -s ${client} -p tcp --dport ${toString port} -j nixos-fw-accept";

  onDisk = {
    RequiresMountsFor = [ disk ];
    ConditionPathIsMountPoint = disk;
  };
in
{
  # Append-only: home can add snapshots but never delete or rewrite them. Pruning runs here.
  services.restic.server = {
    enable = true;
    listenAddress = "192.168.1.200:${toString port}";
    inherit dataDir;
    appendOnly = true;
    htpasswd-file = htpasswd;
    # Not the privateRepos option: its tmpfiles rule would create ${dataDir}/.htpasswd on the root
    # disk whenever the backup disk isn't mounted.
    extraFlags = [ "--private-repos" ];
  };

  # The module makes dataDir restic's home; created at activation, that could land on the root disk.
  users.users.restic = {
    home = lib.mkForce "/var/empty";
    createHome = lib.mkForce false;
  };

  systemd.tmpfiles.rules = [ "d /var/lib/restic-rest-server 0750 root restic -" ];

  systemd.services.restic-data-directory = {
    wantedBy = [ "multi-user.target" ];
    unitConfig = onDisk;
    serviceConfig = {
      Type = "oneshot";
      ExecStart = "${pkgs.coreutils}/bin/install -d -m 0700 -o restic -g restic ${dataDir}";
    };
  };

  systemd.services.restic-rest-server = {
    requires = [ "restic-data-directory.service" ];
    after = [ "restic-data-directory.service" ];
    unitConfig = onDisk // {
      ConditionPathExists = htpasswd;
    };
  };

  systemd.services.restic-home-prune = {
    description = "Forget home's snapshots older than 30 days, prune and check the repository";
    after = [ "restic-data-directory.service" ];
    unitConfig = onDisk // {
      ConditionPathExists = [
        "${repository}/config"
        pruneKeyFile
      ];
    };
    environment = {
      RESTIC_REPOSITORY = repository;
      RESTIC_CACHE_DIR = "/var/cache/restic-home-prune";
    };
    path = [ pkgs.restic ];
    script = ''
      export RESTIC_PASSWORD_FILE=$CREDENTIALS_DIRECTORY/password
      restic unlock
      restic forget --group-by host,tags --keep-within 30d --prune
      restic check
    '';
    serviceConfig = {
      Type = "oneshot";
      User = "restic";
      Group = "restic";
      UMask = "0027";
      LoadCredential = "password:${pruneKeyFile}";
      CacheDirectory = "restic-home-prune";
      CacheDirectoryMode = "0700";
      Nice = 19;
      IOSchedulingClass = "idle";
      PrivateNetwork = true;
      PrivateTmp = true;
      ProtectSystem = "strict";
      ProtectHome = true;
      ReadWritePaths = [ dataDir ];
      NoNewPrivileges = true;
    };
  };

  systemd.timers.restic-home-prune = {
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnCalendar = "*-*-* 13:00";
      Persistent = true;
    };
  };

  environment.systemPackages = [ pkgs.restic ];

  networking.firewall = {
    extraCommands = "iptables -A nixos-fw ${rule}";
    extraStopCommands = "iptables -D nixos-fw ${rule} || true";
  };
}
