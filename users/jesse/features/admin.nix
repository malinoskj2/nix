{ pkgs, ... }:
{
  imports = [
    ../btop.nix
    ../htop.nix
  ];

  home.packages = with pkgs; [
    dig
    killall
  ];
}
