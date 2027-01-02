{
  config,
  lib,
  pkgs,
  ...
}:
let
  # Both Orca's native parser and terminal shells expand this on the execution host.
  sandboxAgentCommand = agent: "~/.orca/nix/bin/orca-sandbox-launch orca-sandbox ${agent}";
  inherit
    (import ../agent-shared.nix {
      inherit lib;
      isHome = false;
    })
    stripFrontmatter
    ;
  orca-ade = pkgs.orca-ade.override {
    inherit (config.orca) nvidiaVideoDecode claudeFirstReplies naturalBehaviors;
    groupChatGuidance = stripFrontmatter (builtins.readFile ../claude/skills/group-chat/SKILL.md);
    hostBotCommands = lib.genAttrs (import ../../../pkgs/sandbox/agent-sandbox/host-bots.nix) (
      botId:
      {
        codex = lib.getExe config.programs.codex.package;
        claude = lib.getExe config.programs.claude-code.finalPackage;
      }
      // lib.optionalAttrs (botId == "3001d2e5-f2ec-4efc-965d-7be4b9e99e02") {
        opencode = lib.getExe config.programs.opencode.package;
        opencode2 = lib.getExe config.programs.opencode.package;
      }
      # Keeps host bots' Antigravity and Grok chats off the sandbox override.
      // lib.optionalAttrs (config.orca.agentResumeWrapper != null) {
        antigravity = lib.getExe pkgs.antigravity-cli;
        # Orca doesn't trust a folder for Grok itself, which without it leaves out the bot's
        # instructions and Orca's hooks.
        grok = lib.getExe (
          pkgs.writeShellScriptBin "grok" ''exec ${lib.getExe pkgs.unstable.grok-build} --trust "$@"''
        );
      }
    );
    sandboxRepos = lib.optional (
      config.orca.agentResumeWrapper != null
    ) "${config.home.homeDirectory}/nix";
    reflinkRepos = [ "${config.home.homeDirectory}/projects/river-boy" ];
    globalSettings = {
      theme = "dark";
      pluginAppThemeDark = "plugin:local.catppuccin-mocha/mocha";
      editorThemeDark = "plugin:local.catppuccin-mocha/mocha";
      keepComputerAwakeWhileAgentsRun = true;
      appFontFamily = "Geist";
      editorFontFamily = "FiraCode Nerd Font Mono";
      terminalFontFamily = "FiraCode Nerd Font Mono";
      terminalThemeDark = "Catppuccin Mocha";
      # Orca otherwise uses its launcher's SHELL, which a dev shell sets to bash.
      terminalDefaultShell = "/run/current-system/sw/bin/zsh";
      # On would bypass Auto's DOM fallback on Wayland, where WebGL context
      # creation can wedge terminal input before any recoverable context loss.
      terminalGpuAcceleration = "auto";
      pluginSystemEnabled = true;
      # The glass titlebar needs an alpha-capable window for Hyprland's blur.
      windowMaterial = "translucent";
      # A child branch fast-forwarded into local main reads as unchanged, not merged.
      workspaceCleanupPolicy = {
        botWorkspaces.enabled = false;
        merged.enabled = true;
        unchanged = {
          enabled = true;
          afterDays = 1;
        };
        inactive = {
          enabled = false;
          afterDays = 30;
          action = "archive";
        };
        automationRuns.enabled = false;
        orchestrationWorkers.enabled = false;
        keepWhen = "any-local-files";
      };
    }
    // lib.optionalAttrs (config.orca.agentResumeWrapper != null) {
      agentCmdOverrides =
        lib.genAttrs [
          "antigravity"
          "claude"
          "codex"
          "grok"
          "opencode"
        ] sandboxAgentCommand
        # Orca files OpenCode 2's sessions under its opencode2 agent, so resuming them needs the same command.
        // {
          opencode2 = sandboxAgentCommand "opencode";
        };
    };
    telemetryOptedIn = false;
    approvedPlugins = lib.optional config.orca.discordPresence.enable "chron0.discord-presence";
    # Generic keeps workspace, branch and machine names out of the activity.
    discordPresenceSettings.detailLevel = "generic";
    inherit (config.orca) agentResumeWrapper codexAccountHomes;
    codexModelSettings =
      (import ../../../pkgs/sandbox/agent-sandbox/codex-model-config.nix { inherit lib; }).settings;
  };
  orcaPending = "%t/orca-declarative-setup.pending";
  orcaWatcher = pkgs.python3.withPackages (ps: [ ps.inotify-simple ]);
  orcaSetup = pkgs.writeText "orca-declarative-setup.json" (
    builtins.toJSON {
      cli = "${orca-ade}/bin/orca-ide";
      plugins = lib.genAttrs (
        lib.optional config.orca.discordPresence.enable "chron0.discord-presence"
        ++ [ "local.catppuccin-mocha" ]
      ) (key: "${orca-ade}/share/orca-ade/plugins/${key}");
      retiredPlugins = [ ];
      baseRefs = config.orca.localBaseRefs;
    }
  );
  orcaSkills = [
    "orca-computer-use"
    "orca-cli"
    "orchestration"
  ];
  # Orca only counts an agent's copy as its own when the agent folder links to a
  # real `.agents/skills` folder holding exactly its SKILL.md; a store link reads
  # as someone else's skill.
  sharedSkills = "${config.home.homeDirectory}/.agents/skills";
  managedSkills = "${sharedSkills}/.orca-nix-managed";
  skillsIn =
    directory:
    lib.genAttrs' orcaSkills (
      skill:
      lib.nameValuePair "${directory}/${skill}" {
        source = config.lib.file.mkOutOfStoreSymlink "${sharedSkills}/${skill}";
      }
    );
in
{
  imports = [
    ../firefox.nix
    ../mpv.nix
    ../pointer-cursor.nix
  ];

  # features/personal.nix turns it on, with the arRPC bridge it talks to.
  options.orca.discordPresence.enable = lib.mkEnableOption "Orca's Discord Rich Presence plugin";

  options.orca.agentResumeWrapper = lib.mkOption {
    type = lib.types.nullOr lib.types.str;
    default = null;
    description = "Command that Orca's automatic Claude, Codex, Antigravity and Grok resumes in local workspaces run through.";
  };

  options.orca.package = lib.mkOption {
    type = lib.types.package;
    default = orca-ade;
    readOnly = true;
    description = "Orca with this profile's settings. The agent sandbox takes its CLI from it, so the host builds and stores one Orca.";
  };

  options.orca.localBaseRefs = lib.mkOption {
    type = lib.types.attrsOf lib.types.str;
    default = {
      "${config.home.homeDirectory}/nix" = "main";
    };
    description = "Initial native worktree base refs, scoped to existing local Orca repositories by exact path; existing persisted choices are preserved.";
  };

  options.orca.nvidiaVideoDecode = lib.mkEnableOption "Orca's VA-API video decode on nvidia-vaapi-driver";

  options.orca.claudeFirstReplies = lib.mkOption {
    type = lib.types.attrsOf (
      lib.types.submodule {
        options = {
          model = lib.mkOption { type = lib.types.str; };
          effort = lib.mkOption { type = lib.types.str; };
        };
      }
    );
    default = { };
    description = "Natural bot groups, by ID, whose members give a post's first visible reply from a separate Claude session on this model and effort, whatever harness each bot uses.";
  };

  options.orca.naturalBehaviors = lib.mkOption {
    type = lib.types.attrsOf (
      lib.types.submodule {
        options = {
          firstRefusal = lib.mkEnableOption "giving the member the initial bids agree an untagged post is for the first turn";
          overlap = lib.mkEnableOption "dropping pending bids that repeat a visible answer";
          deferral = lib.mkEnableOption "reminding bidders of a useful point that didn't get a turn";
          transcriptLinks = lib.mkEnableOption "showing bidders whom each message answered and @mentioned";
        };
      }
    );
    default = { };
    description = "Natural bot groups, by ID, that try out these additions to the bidding.";
  };

  options.orca.codexAccountHomes = lib.mkOption {
    type = lib.types.listOf lib.types.str;
    default = [ ];
    description = "Additional local Codex account homes trusted for history discovery and resume, including Continue in chat.";
  };

  config = {
    home.packages = with pkgs; [
      chromium
      unstable.discord-phoenix
      ffmpeg
      glib
      google-chrome
      imagemagick
      item-close
      mediainfo
      media-inspect
      orca-ade
      orca-json
      pwvucontrol
      wl-clipboard
      worktree-closeout
      youtube-shorts
    ];

    home.file =
      skillsIn ".claude/skills"
      // skillsIn ".gemini/config/skills"
      // {
        ".orca/nix/bin/orca-sandbox-launch" = {
          source = ../../../pkgs/vendor/orca-ade/sandbox-launch.sh;
          executable = true;
        };
      };

    # Runtime CLI calls belong after login, not in builds or HM activation; source paths make
    # installs idempotent and pin them to this generation. sd-switch starts any inactive unit an
    # active target wants, so default.target reruns this on every switch as well as at login.
    systemd.user.services.orca-declarative-setup = {
      Unit = {
        Description = "Install declared Orca plugins and seed scoped repository bases";
        # Hitting the limit would also fail the path unit, which then stops watching for Orca.
        StartLimitIntervalSec = 0;
      };
      Service = {
        # A oneshot would hold up the switch until the script's last retry.
        Type = "exec";
        ExecStartPre = "${pkgs.coreutils}/bin/rm -f ${orcaPending}";
        ExecStart = "${pkgs.python3}/bin/python3 ${../orca/reconcile.py} ${orcaSetup} %S/orca-nix/initialized-repos.json";
        Environment = "PATH=${
          lib.makeBinPath [
            pkgs.coreutils
            pkgs.git
          ]
        }";
        RuntimeMaxSec = 600;
      };
      Install.WantedBy = [ "default.target" ];
    };
    # PathChanged stops watching while setup runs. PathExists rechecks any pending start on exit.
    systemd.user.services.orca-declarative-watch = {
      Unit.Description = "Queue declarative setup when Orca starts";
      Service = {
        Type = "exec";
        ExecStart = "${orcaWatcher}/bin/python3 ${../orca/reconcile.py} --watch ${orcaPending}";
        Restart = "on-failure";
        RestartSec = 5;
      };
      Install.WantedBy = [ "default.target" ];
    };
    systemd.user.paths.orca-declarative-setup = {
      Unit.Description = "Run declarative Orca setup when Orca starts";
      Path.PathExists = orcaPending;
      Install.WantedBy = [ "paths.target" ];
    };

    home.activation.orcaSkills = lib.hm.dag.entryAfter [ "linkGeneration" ] ''
      for skill in ${lib.escapeShellArgs orcaSkills}; do
        target=${lib.escapeShellArg sharedSkills}/$skill
        marker=${lib.escapeShellArg managedSkills}/$skill
        if [ -L "$target" ] || { [ -e "$target" ] && { [ ! -d "$target" ] || [ ! -f "$marker" ]; }; }; then
          echo "Orca skills: leaving unmanaged path $target untouched" >&2
          continue
        fi
        if [ ! -d "$target" ]; then
          run mkdir -p ${lib.escapeShellArg managedSkills}
          run mkdir "$target"
          run touch "$marker"
        fi
        source=${orca-ade}/share/orca-ade/skills/$skill/SKILL.md
        if [ -L "$target/SKILL.md" ] || ! cmp -s "$source" "$target/SKILL.md"; then
          run install -T -m 644 "$source" "$target/SKILL.md"
        fi
      done
    '';

    xdg.mimeApps.enable = true;
  };
}
