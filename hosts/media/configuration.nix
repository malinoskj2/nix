{ pkgs, ... }:
{
  imports = [
    ../common/global.nix
    ../common/optional/docker.nix
    ../common/optional/fail2ban.nix
    ../common/optional/openssh-hardening.nix
    ../common/optional/server-tools.nix
    ../common/optional/sysctl-hardening.nix
    ../common/optional/systemd-boot.nix
    ../common/users/jesse

    ./hardware-configuration.nix
    ./backup-target.nix
    ./media-inspect.nix
    ./containers.nix
    ./nfs.nix
    ./nvidia.nix
    ./samba.nix
    ./storage.nix
  ];

  networking = {
    hostName = "media";
    nameservers = [
      "1.1.1.1"
      "9.9.9.9"
    ];
    firewall.allowPing = false;
  };

  nix = {
    settings.auto-optimise-store = true;
    gc = {
      automatic = true;
      dates = "weekly";
      options = "--delete-older-than 21d";
    };
  };

  boot.kernelPackages = import ../common/kernel-packages.nix pkgs {
    packages = pkgs.linuxPackages;
    version = "6.18.71";
    hash = "sha256-0RyBFHxixeeUl6WyHFPhV8x2/8p2i2d/UthDNmSJZTY=";
  };
  boot.kernel.sysctl."vm.swappiness" = 10;

  users = {
    mutableUsers = false;

    users.jesse = {
      # Pinned: the NFS export squashes every client user to this uid.
      uid = 1000;
      # Read at activation, so the hash stays out of the store. If the file is
      # missing, jesse's password is locked and sudo stops working.
      hashedPasswordFile = "/secret/jesse.passwd";
    };
  };

  security.sudo.execWheelOnly = true;

  # Docker confines every container with its docker-default profile once
  # AppArmor is on, and loads that profile with apparmor_parser.
  security.apparmor.enable = true;
  systemd.services.docker.path = [ pkgs.apparmor-parser ];

  services.openssh = {
    ports = [ 2222 ];
    settings.AllowUsers = [ "jesse" ];
  };

  environment.systemPackages = with pkgs; [
    curl
    dnsutils
    lazydocker
    nvtopPackages.nvidia
    smartmontools
    tmux
  ];

  system.stateVersion = "25.11";
}
