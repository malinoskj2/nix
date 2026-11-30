{
  fileSystems."/mnt/scratch" = {
    device = "/dev/disk/by-uuid/c9a382d4-e7d4-4d91-b4e5-2bf9cb464110";
    fsType = "ext4";
    options = [
      "noatime"
      "nofail"
      "x-systemd.device-timeout=5s"
    ];
  };
}
