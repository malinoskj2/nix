{ config, ... }:
let
  lan = import ../common/lan.nix;
  lanInterface = lan.media.interface;
  client = lan.home.address;
  nfsRule = "-i ${lanInterface} -s ${client} -p tcp --dport 2049 -j nixos-fw-accept";
  options = "rw,sync,no_subtree_check,root_squash,sec=sys";
  # Map all client users to jesse so server-side permissions apply regardless of client UID.
  diskOptions = "rw,sync,no_subtree_check,all_squash,anonuid=${toString config.users.users.jesse.uid},anongid=${toString config.users.groups.users.gid},sec=sys";
in
{
  services.nfs = {
    server = {
      enable = true;
      # Export the mounted disk without crossing the legacy bind mounts below it.
      exports = ''
        /mnt/media3 ${client}(${diskOptions})
        /media ${client}(${diskOptions},mountpoint)
        /media/models ${client}(${options})
      '';
    };
    # NFSv4 needs only port 2049; v3's rpcbind and mountd stay behind the firewall.
    settings.nfsd = {
      udp = false;
      vers3 = false;
    };
  };

  # Without the disks, writes would land in the empty mountpoints on the root disk.
  systemd.services.nfs-server = {
    unitConfig.RequiresMountsFor = [
      "/mnt/media3"
      "/media"
    ];
    wants = [ "models-directory.service" ];
    after = [ "models-directory.service" ];
  };

  networking.firewall = {
    extraCommands = "iptables -A nixos-fw ${nfsRule}";
    extraStopCommands = "iptables -D nixos-fw ${nfsRule} || true";
  };
}
