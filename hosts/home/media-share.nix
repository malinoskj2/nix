{ lib, ... }:
let
  lan = import ../common/lan.nix;
  # Mounted on first access, so boot never waits for the media host.
  # The shares accept writes, so mounted clients retry through server outages.
  share = export: {
    device = "${lan.media.address}:${export}";
    fsType = "nfs";
    options = [
      "nfsvers=4.2"
      "hard"
      "timeo=100"
      "retrans=2"
      "noauto"
      "nofail"
      "_netdev"
      "x-systemd.automount"
      "x-systemd.idle-timeout=10min"
      "x-systemd.mount-timeout=10s"
    ];
  };
in
{
  # The mounts use NFSv4.2 over TCP 2049, including locking and callbacks.
  services.rpcbind.enable = lib.mkForce false;

  fileSystems = {
    "/mnt/media" = share "/media";
    "/mnt/media3" = share "/mnt/media3";
    "/mnt/media-models" = share "/media/models";
  };
}
