{ config, pkgs, ... }:
{
  # The work Mac's VM: work tools only, without features/personal.nix.
  imports = [
    ../global

    ../features/admin.nix
    ../features/cli.nix
    ../features/desktop.nix
    ../features/dev.nix
    ../features/native.nix
    ../features/rust

    ../agent-sandbox.nix
    ../git.nix
  ];

  agentSandbox.package = pkgs.agent-sandbox.override { variant = "work"; };
  home.packages = [ config.agentSandbox.package ];

  # GNOME stands in for the Hyprland desktop until Tohru builds for aarch64.
  dconf.settings."org/gnome/desktop/background" =
    let
      wallpaper = "file://${../hyprland-desktop/wallpapers/mojave-evening.jpg}";
    in
    {
      picture-uri = wallpaper;
      picture-uri-dark = wallpaper;
      picture-options = "zoom";
    };

  home.stateVersion = "26.05";
}
