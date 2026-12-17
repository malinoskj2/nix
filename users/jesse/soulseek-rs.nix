{ pkgs, ... }:
let
  inherit (pkgs.soulseek-rs) skill;
in
{
  home.packages = [ pkgs.soulseek-rs ];

  programs.claude-code.skills.soulseek-rs = skill;
  programs.codex.skills.soulseek-rs = skill;
  programs.opencode.skills.soulseek-rs = skill;
  home.file.".gemini/config/skills/soulseek-rs".source = skill;
}
