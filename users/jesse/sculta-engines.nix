{ pkgs, ... }:
{
  home.packages = [ pkgs.sculta-engines ];

  agentTools = {
    inherit (pkgs.sculta-engines) skills;
    inherit (pkgs.callPackage ../../pkgs/mcp/sculta-engines/mcp.nix { }) mcpServers;
  };
}
