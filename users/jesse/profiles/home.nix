{ config, pkgs, ... }:
{
  imports = [
    ../global

    ../features/admin.nix
    ../features/arxiv-mcp.nix
    ../features/artcraft.nix
    ../features/basalt-a3b.nix
    ../features/cli.nix
    ../features/desktop.nix
    ../features/discord-context.nix
    ../features/dory2.nix
    ../features/dev.nix
    ../features/gflow.nix
    ../features/native.nix
    ../features/personal.nix
    ../features/rust
    ../features/rust/mold.nix

    ./home/local-models.nix
    ../agent-memory.nix
    ../agent-sandbox.nix
    ../datagrip
    ../git.nix
    ../opencode.nix
    ../sbox.nix
    ../ssh-key-login.nix
    ../hyprland-desktop
    ../hyprland-desktop/tohru-assistant.nix
    ../target-sweep.nix
    ../tmp-sweep.nix
    ../youtube-context
  ];

  home.packages = [
    config.agentSandbox.package
    pkgs.colab-cli
    pkgs.monitor-recorder

    # The owner's House in the Rain AWS setup (docs/aws-deploy.md): host only, never in sandboxes.
    pkgs.awscli2
    pkgs.pulumi-cli
  ];

  # The side monitor stands portrait on the left, so the main monitor starts at its rotated width.
  desktop.monitors = {
    main = {
      output = "DP-2";
      mode = "1920x1080@360";
      position = "1080x0";
    };
    side = {
      output = "DP-1";
      mode = "1920x1080@144";
      position = "0x0";
      transform = 1;
    };
  };

  wallpaper.launcher.enable = true;

  orca.nvidiaVideoDecode = true;

  services.discord-context.excludedGuilds = [
    "902708289098375209" # ogchat
  ];

  home.stateVersion = "25.11";
}
