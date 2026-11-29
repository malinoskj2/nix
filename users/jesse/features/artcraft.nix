{ pkgs, ... }:
let
  artcraft = pkgs.callPackage ../../../pkgs/agent-sandbox/artcraft.nix { };
in
{
  home.packages = artcraft.packages;

  programs.claude-code.mcpServers = artcraft.stdio;
  programs.codex.settings.mcp_servers = artcraft.stdio;
  programs.opencode.settings.mcp.servers = artcraft.opencode;
  programs.antigravity.mcpServers = artcraft.stdio;
}
