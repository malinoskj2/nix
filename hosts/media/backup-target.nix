{
  config,
  lib,
  pkgs,
  ...
}:
let
  disk = "/mnt/media3";
  # Root-owned, so jesse can't create entries in it or move the repository out of it. jesse owns
  # the disk's root, though, so can rename the whole directory away and leave something in its place.
  parent = "${disk}/backups";
  dataDir = "${parent}/restic";
  repository = "${dataDir}/home";
  stateDir = "/var/lib/restic-rest-server";
  htpasswd = "${stateDir}/htpasswd";
  tlsCert = "${stateDir}/tls.crt";
  tlsKey = "${stateDir}/tls.key";
  pruneKeyFile = "/secret/restic-home-prune.password";
  lan = import ../common/lan.nix;
  inherit (lan.media) address;
  port = 8470;
  maxSize = 300 * 1000 * 1000 * 1000;
  lanInterface = lan.media.interface;
  client = lan.home.address;
  rule = "-i ${lanInterface} -s ${client} -d ${address} -p tcp --dport ${toString port} -j nixos-fw-accept";
  systemctl = lib.getExe' config.systemd.package "systemctl";

  onDisk = {
    RequiresMountsFor = [ disk ];
    ConditionPathIsMountPoint = disk;
  };

  # Walks into each directory without following a symlink, then sets owner and mode on the
  # directory it's in, so whatever jesse leaves at these paths can't redirect a chown. A restic
  # directory that restic doesn't own wasn't made here, so it's refused rather than adopted.
  dataDirectory = pkgs.writeShellScript "restic-data-directory" ''
    set -euo pipefail
    refuse() {
      echo "restic-data-directory: $*" >&2
      exit 1
    }
    enter() {
      local name=$1 expected=$2
      [[ ! -L $name ]] || refuse "$expected is a symlink"
      created=false
      if [[ ! -e $name ]]; then
        mkdir -m 0700 -- "$name"
        created=true
      fi
      cd -P -- "$name"
      [[ $(pwd -P) == "$expected" ]] || refuse "$expected changed while it was checked"
    }
    cd -P -- ${disk}
    [[ $(pwd -P) == ${disk} ]] || refuse "${disk} resolves elsewhere"
    enter backups ${parent}
    chown root:root .
    chmod 0755 .
    enter restic ${dataDir}
    if $created; then
      chown restic:restic .
    fi
    [[ $(stat -c %U:%G .) == restic:restic ]] || refuse "${dataDir} isn't restic's"
    chmod 0700 .
  '';
in
{
  # Append-only: home can add snapshots but not delete or rewrite them, and pruning runs here.
  # Together with the automated prune, that protects against accidental deletion and naive
  # ransomware on home, not against a restic-aware attacker holding home's repository key: they can
  # upload index and snapshot files that make the next prune delete live data (restic/restic#5041).
  services.restic.server = {
    enable = true;
    listenAddress = "${address}:${toString port}";
    inherit dataDir;
    appendOnly = true;
    htpasswd-file = htpasswd;
    # Not the privateRepos option: its tmpfiles rule would create ${dataDir}/.htpasswd on the root
    # disk whenever the backup disk isn't mounted.
    extraFlags = [
      "--private-repos"
      "--max-size=${toString maxSize}"
      "--tls"
      "--tls-cert=${tlsCert}"
      "--tls-key=${tlsKey}"
      "--tls-min-ver=1.3"
    ];
  };

  # The module makes dataDir restic's home; created at activation, that could land on the root disk.
  users.users.restic = {
    home = lib.mkForce "/var/empty";
    createHome = lib.mkForce false;
  };

  systemd.tmpfiles.rules = [ "d ${stateDir} 0750 root restic -" ];

  systemd.services.restic-data-directory = {
    wantedBy = [ "multi-user.target" ];
    unitConfig = onDisk;
    serviceConfig = {
      Type = "oneshot";
      ExecStart = dataDirectory;
    };
  };

  systemd.services.restic-rest-server = {
    requires = [ "restic-data-directory.service" ];
    after = [ "restic-data-directory.service" ];
    unitConfig = onDisk // {
      ConditionPathExists = [
        htpasswd
        tlsCert
        tlsKey
      ];
    };
  };

  # The server is down for the whole prune, so nothing new lands while forget and prune decide what
  # to delete, and any lock left by an interrupted backup can be removed.
  systemd.services.restic-home-prune = {
    description = "Forget home's snapshots older than 30 days, prune and check the repository";
    requires = [ "restic-data-directory.service" ];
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
      restic unlock --remove-all
      restic forget --group-by host,tags --keep-within 30d --prune
      restic check
    '';
    serviceConfig = {
      Type = "oneshot";
      User = "restic";
      Group = "restic";
      UMask = "0027";
      ExecStartPre = "+${systemctl} stop restic-rest-server.socket restic-rest-server.service";
      ExecStopPost = "+${systemctl} start restic-rest-server.socket";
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

  environment.systemPackages = [
    pkgs.openssl
    pkgs.restic
  ];

  networking.firewall = {
    extraCommands = "iptables -w -A nixos-fw ${rule}";
    extraStopCommands = "iptables -w -D nixos-fw ${rule} || true";
  };
}
