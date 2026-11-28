{ lib, pkgs, ... }:
let
  ghidraMcp = import ../../../pkgs/agent-sandbox/ghidra-mcp.nix;
in
{
  # jesse's own machines (home and katana) only, never the work Mac's VM: the Discord bridge,
  # Zed, Antigravity and Unreal MCP, 3D, research, reverse-engineering and home-LAN tools.
  imports = [
    ../antigravity
    ../arrpc
    ../zed.nix
    ./unreal-mcp.nix
  ];

  orca.discordPresence.enable = true;

  home.packages = with pkgs; [
    blender
    ghidra
    ktx-tools
    last30days
    media-transcribe
    mold
    tiktok-search
    vulkan-tools
    yt-dlp

    ata-devs
    battery
    find-service
    media-web
    smartmontools
    wifi-connect
  ];

  programs.codex.settings.mcp_servers.ghidra = ghidraMcp // {
    command = lib.getExe pkgs.pyghidra-mcp;
  };
  programs.opencode.settings.mcp.servers.ghidra = {
    type = "local";
    command = [ (lib.getExe pkgs.pyghidra-mcp) ];
    disabled = !ghidraMcp.enabled;
    timeout = {
      startup = ghidraMcp.startup_timeout_sec * 1000;
      execution = ghidraMcp.tool_timeout_sec * 1000;
    };
  };
}
