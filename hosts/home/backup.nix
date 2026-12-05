{
  config,
  lib,
  pkgs,
  ...
}:
let
  home = "/home/jesse";
  repository = "rest:http://192.168.1.200:8470/home/";
  passwordFile = config.secrets.host.restic-home-password.path;
  restEnvFile = config.secrets.host.restic-home-rest.path;
  stateDir = "/var/lib/restic-home";
  orcaSnapshots = "${stateDir}/orca-db";
  stamp = "${stateDir}/last-success";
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
  tmpReports = pkgs.writeShellScript "restic-home-tmp-reports" ''
    set -u
    PATH=${
      lib.makeBinPath [
        pkgs.coreutils
        pkgs.findutils
        pkgs.gnutar
      ]
    }
    list=$(mktemp)
    trap 'rm -f "$list"' EXIT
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
         -print0 \) 2>/dev/null | sort -z >"$list"
    tar --create --file=- --null --no-recursion --files-from="$list" \
      --ignore-failed-read --warning=no-file-changed --warning=no-file-removed --warning=no-file-shrank
    rc=$?
    [ "$rc" -le 1 ]
  '';

  snapshotOrcaDbs = ''
    install -d -o jesse -g users -m 0700 ${orcaSnapshots}
    rm -f ${orcaSnapshots}/*.db
    for db in ${home}/.config/orca/*.db; do
      [ -f "$db" ] || continue
      ${lib.getExe' pkgs.util-linux "setpriv"} --reuid=jesse --regid=users --init-groups \
        ${lib.getExe pkgs.sqlite} -init /dev/null -cmd '.timeout 30000' "$db" ".backup '${orcaSnapshots}/$(basename "$db")'"
    done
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
        notify-send --urgency=critical --app-name=Backup "$1" "$2"
      }
      for unit in restic-backups-home.service restic-backups-home-reports.service; do
        result=$(systemctl show --property=Result --value "$unit")
        if [[ $result != success ]]; then
          notify "Backup failed" "$unit: $result. See journalctl -u $unit."
        fi
      done
      if [[ ! -e ${stamp} ]]; then
        notify "No backup yet" "restic-backups-home hasn't finished a backup on this machine."
      else
        age=$(($(date +%s) - $(stat -c %Y ${stamp})))
        if ((age > ${toString staleHours} * 3600)); then
          notify "Backup is $((age / 3600)) hours old" "The nightly backup to media hasn't succeeded since $(date -d @"$(stat -c %Y ${stamp})" '+%a %d %b %H:%M')."
        fi
      fi
    '';
  };
in
{
  secrets.host = {
    restic-home-password.owner = "root";
    restic-home-rest.owner = "root";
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
      backupPrepareCommand = snapshotOrcaDbs;
      backupCleanupCommand = "rm -f ${orcaSnapshots}/*.db";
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
      timerConfig = null;
    };
  };

  systemd.tmpfiles.rules = [ "d ${stateDir} 0755 root root -" ];

  systemd.services = {
    restic-backups-home = {
      wants = [ "restic-backups-home-reports.service" ];
      # Skipped, not failed, while the secret store is locked; the watcher reports the gap.
      unitConfig.ConditionPathExists = [
        passwordFile
        restEnvFile
      ];
      serviceConfig = resources // {
        # 3: the snapshot was saved, but some files vanished or couldn't be read mid-run.
        SuccessExitStatus = 3;
        ExecStartPost = "${lib.getExe' pkgs.coreutils "touch"} ${stamp}";
      };
    };
    restic-backups-home-reports = {
      after = [ "restic-backups-home.service" ];
      unitConfig.ConditionPathExists = [
        passwordFile
        restEnvFile
      ];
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
