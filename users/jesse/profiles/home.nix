{
  config,
  osConfig,
  pkgs,
  ...
}:
let
  scratchMount = "/mnt/scratch";
  scratchFs = osConfig.fileSystems.${scratchMount};
in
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
    ../features/dev.nix
    ../features/local-models.nix
    ../features/native.nix
    ../features/personal.nix
    ../features/rust
    ../features/rust/mold.nix

    ../agent-sandbox.nix
    ../gpu-watch.nix
    ../datagrip
    ../git.nix
    ../opencode.nix
    ../ssh-key-login.nix
    ../hyprland-desktop
    ../target-sweep.nix
    ../tmp-sweep.nix
    ../youtube-context
  ];

  home.packages = [
    pkgs.colab-cli
    pkgs.monitor-recorder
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

  services.gpu-watch.enable = true;

  services.local-models = {
    autoSync = false;
    stores = {
      scratch = "${scratchMount}/models";
      install = "${config.xdg.dataHome}/model-stores/install";
      media = "/mnt/media-models";
    };
    defaultStore = "media";
    mountedStores = [ "media" ];
    storeMounts.media = {
      types = [
        "nfs"
        "nfs4"
      ];
      source = "192.168.1.200:/media/models";
    };
    # The media host's drive also takes its media downloads.
    storeReserves.media = 1024;
    cacheTiers = {
      scratch = {
        store = "scratch";
        mount = scratchMount;
        mountSpec = {
          types = [ scratchFs.fsType ];
          source = scratchFs.device;
        };
        maxBytes = 1200000000000;
        modelBelowBytes = 200000000000;
        freeBytes = 10000000000;
      };
      install = {
        store = "install";
        mount = "/";
        maxBytes = 200000000000;
        modelBelowBytes = 50000000000;
        freeBytes = 10000000000;
        legacyPaths = [ "${config.xdg.cacheHome}/qwen-prompt/strata" ];
      };
    };
    evictIdleDays = 30;
  };

  services.discord-context.excludedGuilds = [
    "902708289098375209" # ogchat
  ];

  home.stateVersion = "25.11";
}
