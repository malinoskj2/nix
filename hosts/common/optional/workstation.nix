{ lib, pkgs, ... }:
{
  # Orca computer use reads and controls applications through the accessibility bus.
  services.gnome.at-spi2-core.enable = true;

  nix.settings = {
    # NixOS adds https://cache.nixos.org/ with mkAfter (order 1500), so place extra caches
    # after it to query the primary cache first.
    substituters = lib.mkOrder 1600 [
      "https://nix-community.cachix.org"
      # CUDA builds of nixpkgs, which cache.nixos.org leaves out as unfree.
      "https://cache.nixos-cuda.org"
      "https://cache.flox.dev"
    ];
    trusted-public-keys = [
      "nix-community.cachix.org-1:mB9FSh9qf2dCimDSUo8Zy7bkq5CX+/rkCWyvRCYg3Fs="
      "cache.nixos-cuda.org:74DUi4Ye579gUqzH4ziL9IyiJBlDpMRn9MBN8oNan9M="
      "flox-cache-public-1:7F4OyH7ZCnFhcze3fJdfyXYLQw/aV7GEed86nQ7IsOs="
    ];
    max-substitution-jobs = 32;
    http-connections = 50;
    keep-outputs = true;
  };

  programs = {
    ssh = {
      startAgent = true;
      agentTimeout = "24h";
      extraConfig = ''
        AddKeysToAgent yes
      '';
    };
    nix-ld = {
      enable = true;
      libraries = [ pkgs.libcap ];
    };
  };

  environment.systemPackages = with pkgs; [
    lshw
    pciutils
    unzip
    usbutils
    wget

    # The noprefix build shadows GNU coreutils, so ls, cp and the rest run uutils.
    uutils-coreutils-noprefix
  ];
}
