{ pkgs, ... }:
let
  reMcp = pkgs.callPackage ../../../pkgs/re-toolkit/mcp.nix { };
in
{
  # jesse's own machine (home) only, never the work Mac's VM: the Discord bridge and
  # sentiment shield, Antigravity and Unreal MCP, 3D, research, reverse-engineering
  # and Soulseek tools.
  imports = [
    ../antigravity
    ../arrpc
    ../discord-sentiment-shield
    ../sculta-engines.nix
    ../soulseek-rs.nix
    ./nixos-mcp.nix
    ./unreal-mcp.nix
  ];

  orca.discordPresence.enable = true;

  # Dragon Squad
  orca.claudeFirstReplies."ec7cb800-ea48-430a-b2c8-106d1451cea7" = {
    model = "sonnet";
    effort = "low";
  };
  orca.naturalBehaviors."ec7cb800-ea48-430a-b2c8-106d1451cea7".firstRefusal = true;

  home.packages = with pkgs; [
    # CUDA builds enable Cycles' CUDA and OptiX devices.
    pkgsWithCuda.blender
    drive-writes
    h1-reports
    ktx-tools
    last30days
    media-transcribe
    reddit-answers
    tiktok-search
    vulkan-tools
    yt-dlp

    media-web
    re-toolkit
    smartmontools
  ];

  programs.antigravity.mcpServers = reMcp.antigravity;
  programs.claude-code.mcpServers = reMcp.claude;
  programs.codex.settings.mcp_servers = reMcp.codex;
  programs.opencode.settings.mcp.servers = reMcp.opencode;

  programs.claude-code.skills.reverse-engineer-anything = pkgs.rea.skill;
  programs.codex.skills.reverse-engineer-anything = pkgs.rea.skill;
  programs.opencode.skills.reverse-engineer-anything = pkgs.rea.skill;

  agentInstructions.extraRules.reverse-engineering = ../claude/rules/reverse-engineering.md;
}
