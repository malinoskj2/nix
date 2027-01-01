{ pkgs, ... }:
{
  home.packages = [ pkgs.gflow-cli ];

  agentTools = {
    inherit (pkgs.callPackage ../../../pkgs/mcp/gflow-cli/settings.nix { }) mcpServers;
  };
}
