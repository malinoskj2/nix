{
  config,
  lib,
  pkgs,
  ...
}:
let
  ssh = "${config.xdg.dataHome}/agent-sandbox/ssh";
  package = config.agentSandbox.package;
  gpu = package.variant == "home";
in
{
  options.agentSandbox.package = lib.mkOption {
    type = lib.types.package;
    default = pkgs.agent-sandbox;
    defaultText = lib.literalExpression "pkgs.agent-sandbox";
    description = ''
      The sandbox this host runs. The work Mac's VM sets
      `pkgs.agent-sandbox.override { variant = "work"; }`, without the GPU, Steam, Unreal or
      local models.
    '';
  };

  config = lib.mkMerge [
    {
      # Orca resumes agents when it reopens; this resumes the ones `sandbox` started in a sandbox again.
      orca.agentResumeWrapper = "agent-sandbox-resume";
      # Continue in chat admits hook transcript paths only inside recognized account homes.
      # The launcher mounts this selected account at the same host path when Chat resumes it.
      orca.codexAccountHomes = [ "${config.xdg.dataHome}/agent-sandbox/home/.codex" ];
      # Sandboxed Claude shares ~/.claude/projects, but sandboxed Codex keeps its own home.
      orca.usageInsightsSettings.extraCodexFolders = [
        "${config.xdg.dataHome}/agent-sandbox/home/.codex"
      ];

      systemd.user.services."agent-sandbox@" = {
        Unit = {
          Description = "Agent sandbox %i";
          # Running sessions keep their launcher; updates apply on the next start.
          X-SwitchMethod = "keep-old";
        };
        Service = {
          Environment = "AGENT_SANDBOX_NAME=agent-sandbox-%i";
          WorkingDirectory = "%h/projects";
          ExecStart = "${lib.getExe package} sleep infinity";
          # The launcher exits 143 on SIGTERM.
          SuccessExitStatus = 143;
        };
      };

      # Sandbox launchers start it; it then stays up for later sandboxes.
      systemd.user.services.agent-sandbox-codex-server = {
        Unit.Description = "Codex app-server shared by the agent sandboxes";
        Service = {
          ExecStart = lib.getExe' package "agent-sandbox-codex-server";
          Restart = "on-failure";
          RestartSec = 5;
        };
      };

      # Wipes the shared sandbox home except logins, Steam and the kept caches, at
      # most weekly and only while no sandbox runs.
      systemd.user.services.agent-sandbox-clean = {
        Unit.Description = "Clean the agent sandbox home";
        Service = {
          Type = "oneshot";
          ExecStart = "${lib.getExe' package "agent-sandbox-clean"} --if-older-than 7";
          SuccessExitStatus = 75;
        };
      };

      systemd.user.timers.agent-sandbox-clean = {
        Unit.Description = "Clean the agent sandbox home when it is idle";
        Timer = {
          OnCalendar = "hourly";
          Persistent = true;
        };
        Install.WantedBy = [ "timers.target" ];
      };

      # Running sandboxes pick up a host sign-in or refresh, and the timer repairs a sandbox
      # whose own refresh failed after the host's last change. It reads files sandboxes write,
      # so it runs bounded.
      systemd.user.services.agent-sandbox-credentials = {
        Unit.Description = "Give the agent sandboxes the host's Claude login";
        Service = {
          Type = "oneshot";
          ExecStart = lib.getExe' package "agent-sandbox-sync-credentials";
          TimeoutStartSec = "1min";
          MemoryMax = "128M";
          CPUQuota = "50%";
          TasksMax = 32;
          Nice = 10;
        };
      };

      systemd.user.paths.agent-sandbox-credentials = {
        Unit.Description = "Watch the host's Claude login for the agent sandboxes";
        Path.PathChanged = "${config.home.homeDirectory}/.claude/.credentials.json";
        Install.WantedBy = [ "paths.target" ];
      };

      systemd.user.timers.agent-sandbox-credentials = {
        Unit.Description = "Repair the agent sandboxes' Claude logins";
        # A calendar schedule keeps firing after a failed run, unlike one counted from the
        # service's last activation.
        Timer.OnCalendar = "*:0/5";
        Install.WantedBy = [ "timers.target" ];
      };

      # Sandboxes mount this directory, so a running session sees the image a switch installed and
      # sandbox-smoke can say its own is stale.
      xdg.configFile."agent-sandbox/image-tag".text = package.image.imageTag;

      # ~/.ssh/config stays hand-written; it pulls this in with `Include config.d/*`.
      home.file.".ssh/config.d/agent-sandbox".text = ''
        Host sandbox-*
          ProxyCommand ${lib.getExe' package "agent-sandbox-ssh"} %n
          User ${config.home.username}
          IdentityFile ${ssh}/client_ed25519
          IdentitiesOnly yes
          HostKeyAlias agent-sandbox
          UserKnownHostsFile ${ssh}/known_hosts
          StrictHostKeyChecking yes
      '';
    }

    (lib.mkIf gpu {
      # Host /proc can attribute NVIDIA's host PIDs across every sandbox namespace.
      # The existing shared scheduler mount exposes only this read-only telemetry API.
      systemd.user.sockets.gpu-scheduler-telemetry = {
        Unit.Description = "GPU reservation memory telemetry";
        Socket = {
          ListenStream = "%t/gpu-scheduler/telemetry.sock";
          SocketMode = "0600";
          DirectoryMode = "0700";
          RemoveOnStop = true;
        };
        Install.WantedBy = [ "sockets.target" ];
      };
      systemd.user.services.gpu-scheduler-telemetry = {
        Unit.Description = "Attribute GPU memory to reservations across sandboxes";
        Service = {
          ExecStart = lib.getExe' pkgs.gpu-scheduler "gpu-scheduler-telemetry";
          NoNewPrivileges = true;
          Restart = "on-failure";
        };
      };
    })
  ];
}
