_:
let
  unrealMcp = import ../../../pkgs/sandbox/agent-sandbox/unreal-mcp.nix;
in
{
  # The editor's server is usually not running, so only Claude Code, which connects quietly, has
  # it on by default.
  agentTools.mcpServers.unreal-mcp = {
    inherit (unrealMcp) url;
    toolTimeout = 120;
    overrides = {
      codex = {
        enabled = false;
        startup_timeout_sec = 30;
      };
      grok.enabled = false;
      opencode.disabled = true;
      antigravity.disabled = true;
    };
  };
  home.file.".codex/unreal.config.toml".text = ''
    [mcp_servers.unreal-mcp]
    enabled = true
  '';
}
