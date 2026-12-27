{ pkgs, ... }:
let
  device = "/dev/disk/by-uuid/c9a382d4-e7d4-4d91-b4e5-2bf9cb464110";
in
{
  fileSystems."/mnt/scratch" = {
    inherit device;
    fsType = "ext4";
    options = [
      "noatime"
      "nofail"
      "x-systemd.device-timeout=5s"
    ];
  };

  systemd.services.steam-scratch-library = {
    description = "Prepare the Steam library on the scratch SSD";
    wantedBy = [
      "multi-user.target"
      "mnt-scratch.mount"
    ];
    after = [ "mnt-scratch.mount" ];
    unitConfig.ConditionPathIsMountPoint = "/mnt/scratch";
    path = [
      pkgs.coreutils
      pkgs.util-linux
      pkgs.bash
    ];
    environment = {
      inherit device;
      mount = "/mnt/scratch";
    };
    serviceConfig.Type = "oneshot";
    script = builtins.readFile ./steam-library.sh;
  };
}
