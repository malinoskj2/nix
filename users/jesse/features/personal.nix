{ lib, pkgs, ... }:
let
  reMcp = pkgs.callPackage ../../../pkgs/re-toolkit/mcp.nix { };
  reRule = ../claude/rules/reverse-engineering.md;
in
{
  # jesse's own machines (home and katana) only, never the work Mac's VM: the Discord bridge and
  # sentiment shield, Zed, Antigravity and Unreal MCP, 3D, research, reverse-engineering,
  # Soulseek and home-LAN tools.
  imports = [
    ../antigravity
    ../arrpc
    ../discord-sentiment-shield
    ../sculta-engines.nix
    ../soulseek-rs.nix
    ../zed.nix
    ./unreal-mcp.nix
  ];

  orca.discordPresence.enable = true;

  home.shellAliases = {
    ata-devs = ''find /sys/block -name 'sd*' | sort | xargs -r readlink | awk 'match($0, /^\.\.\/devices(\/.+)\/host[0-9]+\/target([0-9]+):([0-9]+):([0-9]+)\/[0-9:]+\/block\/([^\/]+)$/, m) { if (m[1] ~ /\/usb[0-9]*\//) { print "(Device " m[5] " is not an ATA device, but a USB device [e. g. a pen drive])"; next } id = ""; f = "/sys/devices" m[1] "/host" m[2] "/scsi_host/host" m[2] "/unique_id"; getline id < f; close(f); print m[5] ": ata" id "." m[3] m[4] }' '';
    battery = "cat /sys/class/power_supply/BAT0/{capacity,status}";
    find-plex = "nmap --open -p 32400 192.168.1.0/24 | awk '/scan report/ { print $5 }'";
    find-qbittorrent = "nmap --open -p 8080 192.168.1.0/24 | awk '/scan report/ { print $5 }'";
  };

  home.packages = with pkgs; [
    blender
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

  programs.claude-code.mcpServers = reMcp.claude;
  programs.codex.settings.mcp_servers = reMcp.codex;
  programs.opencode.settings.mcp.servers = reMcp.opencode;

  programs.claude-code.skills.reverse-engineer-anything = pkgs.rea.skill;
  programs.codex.skills.reverse-engineer-anything = pkgs.rea.skill;
  programs.opencode.skills.reverse-engineer-anything = pkgs.rea.skill;

  programs.claude-code.rules.reverse-engineering = reRule;
  programs.codex.context = lib.mkAfter ("\n" + builtins.readFile reRule);
  programs.opencode.context = lib.mkAfter ("\n" + builtins.readFile reRule);
}
