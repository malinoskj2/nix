{ config, pkgs, ... }:
{
  # The shared s&box SDK, built from Facepunch/sbox-public. The agent sandbox mounts it read-only.
  xdg.configFile."agent-sandbox/sbox-root".text =
    "${config.home.homeDirectory}/projects/river-boy/.tmp/sbox";

  agentTools.skills.sbox = pkgs.sbox-tools.skill;
}
