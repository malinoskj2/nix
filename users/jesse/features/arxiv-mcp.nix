{ pkgs, ... }:
{
  agentTools = {
    inherit (pkgs.callPackage ../../../pkgs/arxiv-mcp-server/settings.nix { }) mcpServers;
  };
}
