{ pkgs, ... }:
{
  agentTools = {
    inherit (pkgs.callPackage ../../../pkgs/mcp/arxiv-mcp-server/settings.nix { }) mcpServers;
  };
}
