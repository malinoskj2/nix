{ config, pkgs, ... }:
let
  inherit (pkgs.sbox-tools) skill;
in
{
  # The shared s&box SDK, built from Facepunch/sbox-public. The agent sandbox mounts it read-only.
  xdg.configFile."agent-sandbox/sbox-root".text =
    "${config.home.homeDirectory}/projects/river-boy/.tmp/sbox";

  programs.claude-code.skills.sbox = skill;
  programs.codex.skills.sbox = skill;
  programs.opencode.skills.sbox = skill;
  home.file.".gemini/config/skills/sbox".source = skill;
}
