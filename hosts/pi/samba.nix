let
  lan = import ../common/lan.nix;
  smbRule = "-s ${lan.subnet} -p tcp --dport 445 -j nixos-fw-accept";
in
{
  # Samba passwords are not declarative; set them with `smbpasswd -a <user>` on the host.
  services.samba = {
    enable = true;
    nmbd.enable = false;
    settings = {
      global = {
        "disable netbios" = "yes";
        "hosts allow" = "${lan.subnet} 127.0.0.1 localhost";
        "hosts deny" = "ALL";
        "load printers" = "no";
        "map to guest" = "never";
        "restrict anonymous" = "2";
        "server min protocol" = "SMB3";
        "server string" = "pi";
        "smb ports" = "445";
      };
      public = {
        "create mask" = "0644";
        "directory mask" = "0755";
        path = "/media";
        "read only" = "no";
        "valid users" = "pi";
      };
    };
  };

  networking.firewall = {
    extraCommands = "iptables -A nixos-fw ${smbRule}";
    extraStopCommands = "iptables -D nixos-fw ${smbRule} || true";
  };
}
