{ pkgs, ... }:
{
  agentTools = { inherit (pkgs.callPackage ../../../pkgs/mcp-nixos/settings.nix { }) mcpServers; };
}
