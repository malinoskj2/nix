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
    ../hyprland-desktop
  ];

  agentSandbox.package = pkgs.agent-sandbox.override { variant = "work"; };
  home.packages = [ config.agentSandbox.package ];

  # Fusion names its displays Virtual-1 onwards, in the order View → Use All Displays brings them up.
  desktop.monitors = {
    main.output = "Virtual-1";
    side.output = "Virtual-2";
  };

  # Zed comes with features/personal.nix, which the work VM leaves out.
  desktop.editor = null;

  # Fusion has no video decoding and no Vulkan driver, so a still image replaces the videos.
  wallpaper.still = ../hyprland-desktop/wallpapers/mojave-evening.jpg;

  # Fusion's virtual GPU draws no hardware cursor planes.
  wayland.windowManager.hyprland.extraConfig = ''
    hl.config({ cursor = { no_hardware_cursors = true } })
  '';

  programs.tohru.assistant = {
    # No wake word, microphone, speech models or voice services on the work machine.
    voice.enable = false;
    # The VM's Orca has no Tohru bot, so chats run locally through the signed-in Claude CLI.
    orcaBot.enable = false;
    persona.enable = false;
  };

  home.stateVersion = "26.05";
}
