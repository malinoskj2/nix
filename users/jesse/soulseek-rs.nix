{ pkgs, ... }:
{
  home.packages = [ pkgs.soulseek-rs ];
  agentTools.skills.soulseek-rs = pkgs.soulseek-rs.skill;
}
