{
  config,
  lib,
  osConfig,
  pkgs,
  ...
}:
let
  cfg = config.programs.claude-code;
  isHome = (osConfig.networking.hostName or null) == "home";
  settingsFile = "${cfg.configDir}/settings.json";
  settingsSource = config.home.file.${settingsFile}.source;
  merge-settings = pkgs.writeShellApplication {
    name = "claude-merge-settings";
    runtimeInputs = [ pkgs.jq ];
    text = builtins.readFile ./merge-settings.sh;
  };
  archive-completed-task = pkgs.writeShellApplication {
    name = "archive-completed-task";
    runtimeInputs = [ pkgs.jq ];
    text = builtins.readFile ./archive-completed-task.sh;
  };
in
{
  home.file.".claude/keybindings.json".source = ./keybindings.json;
  home.file.${settingsFile}.enable = false;

  # Prefer the wrapper that loads the declared MCP plugin over a native install in ~/.local/bin.
  home.sessionPath = lib.mkIf isHome (lib.mkBefore [ "${cfg.finalPackage}/bin" ]);

  home.activation.claudeSettings = lib.hm.dag.entryAfter [ "linkGeneration" ] ''
    run mkdir -p ${lib.escapeShellArg cfg.configDir}
    run ${lib.getExe merge-settings} ${settingsSource} ${lib.escapeShellArg settingsFile}
    # The agent sandbox seeds its settings.json from this one only once.
    sandboxSettings="${config.xdg.dataHome}/agent-sandbox/home/.claude/settings.json"
    if [ -s "$sandboxSettings" ]; then
      run ${lib.getExe merge-settings} ${settingsSource} "$sandboxSettings"
    fi
  '';

  xdg.mimeApps.defaultApplications."x-scheme-handler/claude-cli" = "claude-code-url-handler.desktop";

  programs.claude-code = {
    enable = true;
    package = pkgs.unstable.claude-code;
    context = ./CLAUDE.md;
    agents = {
      laravel-builder = ./agents/laravel-builder.md;
      laravel-orchestrator = ./agents/laravel-orchestrator.md;
      laravel-reviewer = ./agents/laravel-reviewer.md;
      rust-builder = ./agents/rust-builder.md;
      rust-reviewer = ./agents/rust-reviewer.md;
    };
    skills = {
      codex-image = ./codex-image;
      council = ./skills/council;
      game-latency = ./skills/game-latency;
      gauntlet = ./skills/gauntlet;
      h1-reports = ./skills/h1-reports;
      laravel-build-jesse = ./skills/laravel-build-jesse;
      laravel-orchestrator = ./skills/laravel-orchestrator;
      laravel-review-jesse = ./skills/laravel-review-jesse;
      local-models = ./skills/local-models;
      media-gallery = ./skills/media-gallery;
      orca-worktrees = ./skills/orca-worktrees;
      recommit = ./skills/recommit;
      reddit-answers = ./skills/reddit-answers;
      rust-build-jesse = ./skills/rust-build-jesse;
      rust-design-jesse = ./skills/rust-design-jesse;
      rust-review-jesse = ./skills/rust-review-jesse;
      sandbox-wayland-display = ./skills/sandbox-wayland-display;
      tiktok-search = ./skills/tiktok-search;
      true-random = ./skills/true-random;
      ts-build-jesse = ./skills/ts-build-jesse;
      ts-review-jesse = ./skills/ts-review-jesse;
      video-download = ./skills/video-download;
      vue-build-jesse = ./skills/vue-build-jesse;
      vue-review-jesse = ./skills/vue-review-jesse;
      youtube-search = ./skills/youtube-search;
    }
    // lib.optionalAttrs isHome {
      agent-github = ./skills/agent-github;
      agent-mail = ./skills/agent-mail;
      agent-vault = ./skills/agent-vault;
      audio-transcribe = ./skills/audio-transcribe;
      fal = ./skills/fal;
      game-stream = ./skills/game-stream;
      gpu = ./skills/gpu;
      nix-land = ./skills/nix-land;
      qwen-prompt = ./skills/qwen-prompt;
      qwen-uncensored-prompt = ./skills/qwen-uncensored-prompt;
      youtube-video-summary = ./skills/youtube-video-summary;
    };
    rules = {
      agent-team = ./rules/agent-team.md;
      dev-bin = ./rules/dev-bin.md;
      documentation = ./rules/documentation.md;
      git-push = ./rules/git-push.md;
      languages = ./rules/languages.md;
      local-models = ./rules/local-models.md;
      media = ./rules/media.md;
      nix-run = ./rules/nix-run.md;
      rust = ./rules/rust.md;
      sandbox-display = ./rules/sandbox-display.md;
      sandbox-previews = ./rules/sandbox-previews.md;
      tool-output = ./rules/tool-output.md;
      worktrees = ./rules/worktrees.md;
    }
    // lib.optionalAttrs isHome {
      agent-github = ./rules/agent-github.md;
      agent-mail = ./rules/agent-mail.md;
      fal = ./rules/fal.md;
      gpu = ./rules/gpu.md;
      host-switch = ./rules/host-switch.md;
      orca-restart = ./rules/orca-restart.md;
    };

    settings = {
      model = "claude-opus-5-5[1m]";
      effortLevel = "high";
      modelSettings.claude-opus-5-5.effortLevel = "high";
      theme = "dark";
      skipDangerousModePermissionPrompt = true;
      inputNeededNotifEnabled = true;
      agentPushNotifEnabled = true;
      autoContinueAtUsageLimit = true;
      worktree.baseRef = "head";
      attribution = {
        commit = "";
        pr = "";
      };
      env = {
        CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = "1";
        CLAUDE_CODE_ENABLE_TODO_TOOLS = "1";
        CLAUDE_CODE_AUTO_COMPACT_WINDOW = "400000";
      };
      hooks.PostToolUse = [
        {
          matcher = "TaskUpdate";
          hooks = [
            {
              type = "command";
              command = lib.getExe archive-completed-task;
            }
          ];
        }
      ];
      permissions = {
        allow = [ "Bash" ];
        ask = [ "Bash(git push:*)" ];
        # Deny rules hold even when permission prompts are bypassed.
        deny = [
          "Read(~/.ssh/**)"
          "Read(~/.gnupg/**)"
          "Read(**/.env)"
          "Read(**/secrets/**)"
          "Bash(git push --force:*)"
          "Bash(git push -f:*)"
          "Bash(git reset --hard:*)"
          "Bash(rm -rf /:*)"
        ];
      };
    };
  };
}
