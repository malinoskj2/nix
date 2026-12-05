{ pkgs, ... }:
let
  arxiv = pkgs.callPackage ../../../pkgs/arxiv-mcp-server/settings.nix { };
in
{
  programs.claude-code.mcpServers = arxiv.stdio;
  programs.codex.settings.mcp_servers = arxiv.codex;
  programs.opencode.settings.mcp.servers = arxiv.opencode;
}
