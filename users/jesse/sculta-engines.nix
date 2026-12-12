{ pkgs, ... }:
let
  mcp = pkgs.callPackage ../../pkgs/sculta-engines/mcp.nix { };
  inherit (pkgs.sculta-engines) skills;
in
{
  home.packages = [ pkgs.sculta-engines ];

  programs.claude-code.mcpServers = mcp.claude;
  programs.codex.settings.mcp_servers = mcp.codex;
  programs.opencode.settings.mcp.servers = mcp.opencode;

  programs.claude-code.skills = skills;
  programs.codex.skills = skills;
  programs.opencode.skills = skills;
}
