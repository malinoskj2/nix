{ pkgs, ... }:
{
  imports = [
    ../btop.nix
    ../htop.nix
  ];

  home.shellAliases = {
    ata-devs = ''find /sys/block -name 'sd*' | sort | xargs -r readlink | awk 'match($0, /^\.\.\/devices(\/.+)\/host[0-9]+\/target([0-9]+):([0-9]+):([0-9]+)\/[0-9:]+\/block\/([^\/]+)$/, m) { if (m[1] ~ /\/usb[0-9]*\//) { print "(Device " m[5] " is not an ATA device, but a USB device [e. g. a pen drive])"; next } id = ""; f = "/sys/devices" m[1] "/host" m[2] "/scsi_host/host" m[2] "/unique_id"; getline id < f; close(f); print m[5] ": ata" id "." m[3] m[4] }' '';
    battery = "cat /sys/class/power_supply/BAT0/{capacity,status}";
    find-plex = "nmap --open -p 32400 192.168.1.0/24 | awk '/scan report/ { print $5 }'";
    find-qbittorrent = "nmap --open -p 8080 192.168.1.0/24 | awk '/scan report/ { print $5 }'";
  };

  home.packages = with pkgs; [
    media-web

    dig
    killall
    smartmontools
  ];
}
