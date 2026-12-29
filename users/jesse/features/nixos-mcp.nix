{ pkgs, ... }:
let
  nixos = pkgs.callPackage ../../../pkgs/mcp-nixos/settings.nix { };
in
{
  programs.antigravity.mcpServers = nixos.stdio;
  programs.claude-code.mcpServers = nixos.stdio;
  programs.codex.settings.mcp_servers = nixos.codex;
  programs.opencode.settings.mcp.servers = nixos.opencode;
}
