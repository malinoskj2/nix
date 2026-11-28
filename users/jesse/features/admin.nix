{ pkgs, ... }:
{
  imports = [
    ../btop.nix
    ../htop.nix
  ];

  home.shellAliases = {
    ata-devs = "readlink -f /sys/block/sd* | sed -nE 's|.*/(ata[0-9]+)/.*/block/(sd[a-z]+)$|\\2: \\1|p'";
    battery = "cat /sys/class/power_supply/BAT0/{capacity,status}";
    find-plex = "nmap --open -p 32400 192.168.1.0/24";
    find-qbittorrent = "nmap --open -p 8080 192.168.1.0/24";
  };

  home.packages = with pkgs; [
    media-web

    dig
    killall
    smartmontools
  ];
}
