{ pkgs, ... }:
{
  home.packages = [ pkgs.gflow-cli ];

  agentTools = {
    inherit (pkgs.callPackage ../../../pkgs/gflow-cli/settings.nix { }) mcpServers;
  };
}
