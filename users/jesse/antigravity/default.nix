{
  agentMcpClients,
  agentShared,
  config,
  lib,
  pkgs,
  ...
}:
let
  home = config.home.homeDirectory;
  json = pkgs.formats.json { };
  mcpServers = agentMcpClients.antigravity config.agentTools.mcpServers;
  mcpConfig = json.generate "antigravity-mcp-config.json" {
    inherit mcpServers;
  };
  settings = json.generate "antigravity-settings.json" {
    toolPermission = "always-proceed";
    showFeedbackSurvey = false;
    # Deny rules hold in every mode, including --dangerously-skip-permissions.
    permissions = {
      ask = [ "command(git push)" ];
      deny = [
        "read_file(${home}/.ssh)"
        "read_file(${home}/.gnupg)"
        "command(git push --force)"
        "command(git push -f)"
        "command(git reset --hard)"
        "command(rm -rf /)"
      ];
    };
  };
  # agy saves trust, its model and /config choices to settings.json and rewrites it at startup, and
  # `agy mcp` edits mcp_config.json, so Nix's keys are merged into writable files instead of links.
  mergeJson = pkgs.callPackage ./merge-json.nix { };
in
{
  home.packages = [ pkgs.antigravity-cli ];

  home.file = {
    ".gemini/GEMINI.md".text = agentShared.baseContext;
    ".gemini/config/skills" = {
      source = agentShared.skills;
      recursive = true;
    };
  }
  // lib.mapAttrs' (
    name: source: lib.nameValuePair ".gemini/config/skills/${name}" { inherit source; }
  ) config.agentTools.skills
  // lib.mapAttrs' (
    name: text:
    lib.nameValuePair ".gemini/config/rules/${name}.md" {
      # agy silently skips a rule file without a trigger.
      text = "---\ntrigger: always_on\n---\n" + text;
    }
  ) agentShared.plainRules;

  home.activation.antigravitySettings = lib.hm.dag.entryAfter [ "linkGeneration" ] (
    ''
      run ${lib.getExe mergeJson} ${settings} "$HOME/.gemini/antigravity-cli/settings.json"
      # The agent sandbox seeds its settings.json from this one only once.
      sandboxSettings="${config.xdg.dataHome}/agent-sandbox/home/.gemini/antigravity-cli/settings.json"
      if [ -s "$sandboxSettings" ]; then
        run ${lib.getExe mergeJson} ${settings} "$sandboxSettings"
      fi
    ''
    + lib.optionalString (mcpServers != { }) ''
      run ${lib.getExe mergeJson} ${mcpConfig} "$HOME/.gemini/config/mcp_config.json"
    ''
  );
}
