{ pkgs, ... }:
{
  agentTools = {
    inherit (pkgs.callPackage ../../../pkgs/mcp/mcp-nixos/settings.nix { }) mcpServers;
  };
}
