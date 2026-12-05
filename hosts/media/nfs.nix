{ config, ... }:
let
  lanInterface = "enp4s0";
  client = "192.168.1.131";
  nfsRule = "-i ${lanInterface} -s ${client} -p tcp --dport 2049 -j nixos-fw-accept";
  options = "rw,sync,no_subtree_check,root_squash,sec=sys";
  # Every client user, root included, acts as jesse, so home can't reach the backup repository
  # by sending another uid.
  media3Options = "rw,sync,no_subtree_check,all_squash,anonuid=${toString config.users.users.jesse.uid},anongid=${toString config.users.groups.users.gid},sec=sys";
in
{
  services.nfs = {
    server = {
      enable = true;
      exports = ''
        /mnt/media3 ${client}(${media3Options})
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
