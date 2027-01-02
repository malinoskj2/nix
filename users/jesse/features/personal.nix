{ pkgs, ... }:
{
  # jesse's own machine (home) only, never the work Mac's VM: the Discord bridge and
  # sentiment shield, Antigravity, Grok and Unreal MCP, 3D, research, reverse-engineering
  # and Soulseek tools.
  imports = [
    ../antigravity
    ../arrpc
    ../discord-sentiment-shield
    ../grok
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
    reddit-read
    tiktok-search
    vulkan-tools
    youtube-captions
    yt-dlp

    media-web
    re-toolkit
    smartmontools
  ];

  agentTools = {
    inherit (pkgs.callPackage ../../../pkgs/vendor/re-toolkit/mcp.nix { }) mcpServers;
    skills.reverse-engineer-anything = pkgs.rea.skill;
  };

  agentInstructions = {
    personal = true;
    extraRules.reverse-engineering = ../claude/rules/reverse-engineering.md;
  };
}
