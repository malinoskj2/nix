{
  agentMcpClients,
  agentShared,
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.programs.claude-code;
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
  home.sessionPath = lib.mkIf config.agentInstructions.personal (
    lib.mkBefore [ "${cfg.finalPackage}/bin" ]
  );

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
    context = agentShared.baseContext + "\n" + builtins.readFile ./CLAUDE.md;
    agents = {
      laravel-builder = ./agents/laravel-builder.md;
      laravel-orchestrator = ./agents/laravel-orchestrator.md;
      laravel-reviewer = ./agents/laravel-reviewer.md;
      rust-builder = ./agents/rust-builder.md;
      rust-reviewer = ./agents/rust-reviewer.md;
    };
    skills = agentShared.skillSet // config.agentTools.skills;
    mcpServers = agentMcpClients.claude config.agentTools.mcpServers;
    rules = agentShared.claudeRules;

    settings = {
      model = "claude-opus-5-6[1m]";
      effortLevel = "high";
      modelSettings.claude-opus-5-6.effortLevel = "high";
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
      }
      // import ../../../pkgs/sandbox/agent-sandbox/claude-telemetry-off.nix;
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
