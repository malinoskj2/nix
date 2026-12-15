{ lib, pkgs, ... }:
{
  imports = [
    ./security-wrappers.nix
  ];

  # The order reaches nix.conf, so this list stays unsorted.
  nix.settings.experimental-features = [
    "nix-command"
    "flakes"
  ];

  time.timeZone = lib.mkDefault "America/New_York";

  # NixOS 26.11 defaults to loose filtering; none of these hosts route
  # asymmetrically, so keep dropping spoofed sources as before.
  networking.firewall.checkReversePath = "strict";

  environment.systemPackages = with pkgs; [
    git
    vim
  ];
}
