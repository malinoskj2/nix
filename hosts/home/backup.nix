{
  config,
  lib,
  pkgs,
  ...
}:
let
  home = "/home/jesse";
  repository = "rest:https://192.168.1.200:8470/home/";
  passwordFile = config.secrets.host.restic-home-password.path;
  restEnvFile = config.secrets.host.restic-home-rest.path;
  # media's self-signed rest-server certificate, pinned as the only trusted root.
  caCert = config.secrets.host.restic-home-cacert.path;
  secretFiles = [
    passwordFile
    restEnvFile
    caCert
  ];
  stateDir = "/var/lib/restic-home";
  orcaSnapshots = "${stateDir}/orca-db";
  reportsWarnings = "${stateDir}/home-reports.warnings";
  staleHours = 26;

  paths = [
    "${home}/nix"
    "${home}/projects"
    "${home}/orca/workspaces"
    "${home}/.orca"
    "${home}/.claude"
    "${home}/.codex"
    "${home}/.gemini"
    "${home}/.agents"
    "${home}/.ssh"
    "${home}/.gnupg"
    "${home}/projects-archive"
    "${home}/projects-archived"
    "${home}/projects-community"
    "${home}/worlds"
    "${home}/recordings"
    "${home}/permatemp"
    "${home}/crashmon"
    "${home}/.pulumi"
    "${home}/Documents"
    "${home}/Desktop"
    "${home}/Music"
    "${home}/Templates"
    "${home}/Pictures"
    "${home}/Videos"
    "${home}/.mozilla"
    "${home}/.config"
    "${home}/.local/share"
    "${home}/.local/state"
    "/var/lib/secrets"
    "/var/lib/agent-broker-vault"
    "/var/lib/agent-vault-browser"
    "/var/lib/agent-broker-mail"
    "/var/lib/sbctl"
    "/var/lib/nixos"
    orcaSnapshots
  ];

  dirNames = [
    "node_modules"
    ".venv"
    "venv"
    ".direnv"
    ".pnpm-store"
    ".yarn"
    "bower_components"
    "vendor-cache"
    "target"
    "dist"
    "build"
    "out"
    ".next"
    ".nuxt"
    ".turbo"
    ".svelte-kit"
    ".output"
    ".angular"
    ".zig-cache"
    "zig-cache"
    "coverage"
    ".gradle"
    "DerivedDataCache"
    "Intermediate"
    "Binaries"
    "Saved"
    "_build"
    ".stack-work"
    ".cache"
    "__pycache__"
    ".mypy_cache"
    ".pytest_cache"
    ".ruff_cache"
    ".parcel-cache"
    ".eslintcache"
    "Cache"
    "Code Cache"
    "GPUCache"
    "DawnCache"
    "DawnGraphiteCache"
    "DawnWebGPUCache"
    "GraphiteDawnCache"
    "ShaderCache"
    "GrShaderCache"
    "Crashpad"
    "Crash Reports"
    "Service Worker"
    "CacheStorage"
    "cache2"
    "startupCache"
    "component_crx_cache"
    "optimization_guide_model_store"
    "shell-snapshots"
  ];

  excludedPaths = [
    "${home}/.claude/debug"
    "${home}/.claude/telemetry"
    "${home}/.claude/statsig"
    "${home}/.codex/log"
    "${home}/.codex/thread_history_*"
    "${home}/.config/discord"
    "${home}/.config/Code/CachedData"
    "${home}/.config/Epic"
    "${home}/.config/chromium-headless"
    "${home}/.config/orca/speech-models"
    "${home}/.config/orca/*.db"
    "${home}/.config/orca/*.db-wal"
    "${home}/.config/orca/*.db-shm"
    "${home}/.local/share/Steam"
    "${home}/.local/share/unreal-engine"
    "${home}/.local/share/Trash"
    "${home}/.local/share/models"
    "${home}/.local/share/containers"
    "${home}/.local/share/docker"
    "${home}/.local/share/flatpak"
    "${home}/.local/share/baloo"
    "${home}/.local/share/agent-sandbox"
    "${home}/.local/share/model-stores"
    "${home}/.local/share/pnpm"
    "${home}/.local/share/claude/versions"
    "${home}/.local/share/uv"
    "${home}/.local/share/NuGet"
    "${home}/.local/share/vite-plus"
    "${home}/.local/share/zed"
    "${home}/.local/state/nix"
    "${home}/.local/state/home-manager"
  ];

  # Excluding the directory's contents rather than the name keeps files called "build" or "out".
  exclude =
    map (n: "${n}/*") (
      dirNames
      ++ [
        ".tmp"
        "tmp"
      ]
    )
    ++ [ ".tmp-*" ]
    ++ excludedPaths;

  existing = ps: ''
    for p in ${lib.escapeShellArgs ps}; do
      if [ -e "$p" ]; then printf '%s\n' "$p"; fi
    done
  '';

  # restic can't re-include files below an excluded directory, so the reports kept from .tmp and
  # tmp scratch directories go into their own snapshot as one tar stream.
  # Any find error, or a file tar can't read, fails the run; a file that changed while tar read it
  # still goes in, and is reported as a warning.
  tmpReports = pkgs.writeShellScript "restic-home-tmp-reports" ''
    set -uo pipefail
    PATH=${
      lib.makeBinPath [
        pkgs.coreutils
        pkgs.findutils
        pkgs.gnutar
      ]
    }
    list=$(mktemp)
    trap 'rm -f "$list"' EXIT
    rm -f ${reportsWarnings}
    mapfile -t roots < <(${existing paths})
    find "''${roots[@]}" -xdev \
      \( -type d \( ${
        lib.concatMapStringsSep " -o " (n: "-name ${lib.escapeShellArg n}") dirNames
      } \) -prune \) -o \
      \( \( ${
        lib.concatMapStringsSep " -o " (p: "-path ${lib.escapeShellArg p}") excludedPaths
      } \) -prune \) -o \
      \( -type f \( -path '*/.tmp/*' -o -path '*/tmp/*' \) \
         \( -path '*/.tmp/docs/*' -o \( \( -iname '*.md' -o -iname '*.html' -o -iname '*.htm' -o -iname '*.pdf' \) -size -16777216c \) \) \
         -print0 \) | sort -z >"$list" || {
      echo "restic-home-tmp-reports: find failed; no reports snapshot" >&2
      exit 1
    }
    tar --create --file=- --null --no-recursion --files-from="$list"
    rc=$?
    if [ "$rc" -eq 1 ]; then
      echo "tar: some reports changed while being read" >"${reportsWarnings}"
    elif [ "$rc" -ne 0 ]; then
      echo "restic-home-tmp-reports: tar failed with status $rc" >&2
      exit "$rc"
    fi
  '';

  # Run as jesse so SQLite never leaves root-owned -wal or -shm files beside Orca's databases. The
  # dot-command only ever sees a fixed name; the real one is validated and given to mv.
  snapshotOrcaDbs = pkgs.writeShellScript "restic-home-snapshot-orca-dbs" ''
    set -euo pipefail
    PATH=${
      lib.makeBinPath [
        pkgs.coreutils
        pkgs.util-linux
        pkgs.sqlite
      ]
    }
    install -d -o jesse -g users -m 0700 ${orcaSnapshots}
    rm -f ${orcaSnapshots}/*.db ${orcaSnapshots}/.next.db
    for db in ${home}/.config/orca/*.db; do
      [ -f "$db" ] || continue
      name=$(basename -- "$db")
      if [[ ! $name =~ ^[A-Za-z0-9._-]+$ ]]; then
        echo "restic-home: refusing to snapshot $db: unexpected characters in its name" >&2
        exit 1
      fi
      (cd ${orcaSnapshots} &&
        setpriv --reuid=jesse --regid=users --init-groups \
          sqlite3 -init /dev/null -bail -cmd '.timeout 30000' "$db" '.backup .next.db')
      [ -s ${orcaSnapshots}/.next.db ] || {
        echo "restic-home: SQLite wrote an empty snapshot of $db" >&2
        exit 1
      }
      mv -- ${orcaSnapshots}/.next.db "${orcaSnapshots}/$name"
    done
  '';

  # Runs as ExecStopPost, where systemd sets SERVICE_RESULT and EXIT_STATUS.
  recordResult = name: ''
    printf '%s %s %s\n' "$(date +%s)" "''${SERVICE_RESULT:-unknown}" "''${EXIT_STATUS:-unknown}" >${stateDir}/${name}.result
    if [ "''${SERVICE_RESULT:-}" = success ]; then touch ${stateDir}/${name}.last-success; fi
  '';

  common = {
    inherit repository passwordFile;
    environmentFile = restEnvFile;
    initialize = false;
    inhibitsSleep = true;
  };

  resources = {
    Nice = 19;
    IOSchedulingClass = "idle";
    CPUSchedulingPolicy = "batch";
    MemoryMax = "4G";
  };

  watch = pkgs.writeShellApplication {
    name = "restic-home-watch";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.libnotify
      pkgs.systemd
    ];
    text = ''
      notify() {
        notify-send --urgency="$1" --app-name=Backup "$2" "$3"
      }
      for name in home home-reports; do
        unit=restic-backups-$name.service
        result=${stateDir}/$name.result
        stamp=${stateDir}/$name.last-success
        if [[ ! -e $result ]]; then
          notify critical "No backup yet" "$unit hasn't finished a run on this machine."
          continue
        fi
        read -r _ service_result exit_status <"$result"
        if [[ $service_result != success ]]; then
          notify critical "Backup failed" "$unit: $service_result, status $exit_status. See journalctl -u $unit."
        elif [[ $exit_status == 3 ]]; then
          notify normal "Backup incomplete" "$unit saved a snapshot, but some files couldn't be read. See journalctl -u $unit."
        fi
        if [[ -e $stamp ]]; then
          age=$(($(date +%s) - $(stat -c %Y "$stamp")))
          if ((age > ${toString staleHours} * 3600)); then
            notify critical "Backup is $((age / 3600)) hours old" "$unit hasn't succeeded since $(date -d @"$(stat -c %Y "$stamp")" '+%a %d %b %H:%M')."
          fi
        fi
      done
      if [[ -s ${reportsWarnings} ]]; then
        notify normal "Backup warning" "restic-backups-home-reports: $(<${reportsWarnings})"
      fi
    '';
  };
in
{
  secrets.host = {
    restic-home-password.owner = "root";
    restic-home-rest.owner = "root";
    restic-home-cacert.owner = "root";
  };

  services.restic.backups = {
    home = common // {
      dynamicFilesFrom = existing paths;
      inherit exclude;
      extraBackupArgs = [
        "--tag=home"
        "--one-file-system"
        "--exclude-caches"
        "--pack-size=64"
        "--compression=auto"
      ];
      backupPrepareCommand = "${snapshotOrcaDbs}";
      backupCleanupCommand = ''
        rm -f ${orcaSnapshots}/*.db ${orcaSnapshots}/.next.db
        ${recordResult "home"}
      '';
      timerConfig = {
        OnCalendar = "*-*-* 03:30";
        RandomizedDelaySec = "10m";
        Persistent = true;
      };
    };

    home-reports = common // {
      command = [ "${tmpReports}" ];
      extraBackupArgs = [
        "--tag=reports"
        "--stdin-filename=tmp-reports.tar"
        "--pack-size=64"
        "--compression=auto"
      ];
      backupCleanupCommand = recordResult "home-reports";
      timerConfig = null;
    };
  };

  systemd.tmpfiles.rules = [ "d ${stateDir} 0755 root root -" ];

  systemd.services = {
    restic-backups-home = {
      wants = [ "restic-backups-home-reports.service" ];
      environment.RESTIC_CACERT = caCert;
      # Skipped, not failed, while the secret store is locked; the watcher reports the gap.
      unitConfig.ConditionPathExists = secretFiles;
      serviceConfig = resources // {
        # 3: the snapshot was saved, but some files vanished or couldn't be read mid-run. The unit
        # succeeds so the next run isn't held back; the recorded status makes the watcher warn.
        SuccessExitStatus = 3;
      };
    };
    restic-backups-home-reports = {
      after = [ "restic-backups-home.service" ];
      environment.RESTIC_CACERT = caCert;
      unitConfig.ConditionPathExists = secretFiles;
      serviceConfig = resources;
    };
  };

  home-manager.users.jesse.systemd.user = {
    services.restic-home-watch = {
      Unit.Description = "Warn when the nightly backup fails or goes stale";
      Service = {
        Type = "oneshot";
        ExecStart = lib.getExe watch;
      };
    };
    timers.restic-home-watch = {
      Unit.Description = "Check the nightly backup";
      Timer = {
        OnStartupSec = "15min";
        OnCalendar = "*-*-* 00/6:00";
      };
      Install.WantedBy = [ "timers.target" ];
    };
  };
}
