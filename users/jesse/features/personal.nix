{ pkgs, ... }:
let
  reMcp = pkgs.callPackage ../../../pkgs/re-toolkit/mcp.nix { };
in
{
  # jesse's own machine (home) only, never the work Mac's VM: the Discord bridge and
  # sentiment shield, Antigravity and Unreal MCP, 3D, research, reverse-engineering,
  # Soulseek and home-LAN tools.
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

  home.shellAliases = {
    ata-devs = ''find /sys/block -name 'sd*' | sort | xargs -r readlink | awk 'match($0, /^\.\.\/devices(\/.+)\/host[0-9]+\/target([0-9]+):([0-9]+):([0-9]+)\/[0-9:]+\/block\/([^\/]+)$/, m) { if (m[1] ~ /\/usb[0-9]*\//) { print "(Device " m[5] " is not an ATA device, but a USB device [e. g. a pen drive])"; next } id = ""; f = "/sys/devices" m[1] "/host" m[2] "/scsi_host/host" m[2] "/unique_id"; getline id < f; close(f); print m[5] ": ata" id "." m[3] m[4] }' '';
    find-plex = "nmap --open -p 32400 192.168.1.0/24 | awk '/scan report/ { print $5 }'";
    find-qbittorrent = "nmap --open -p 8080 192.168.1.0/24 | awk '/scan report/ { print $5 }'";
  };

  home.packages = with pkgs; [
    blender
    drive-writes
    h1-reports
    ktx-tools
    last30days
    media-transcribe
    mold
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
