{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.wallpaper.launcher;
  tohru = config.programs.tohru;
  assignments = "${config.xdg.stateHome}/wallpaper/assignments.json";
  environment = [
    "TOHRU_MANAGED_CONFIG=${config.home.sessionVariables.TOHRU_MANAGED_CONFIG}"
    "WALLPAPER_ASSIGNMENTS=${assignments}"
  ];
  # The command also finds the owner and its assignments from a terminal or a unit's bare PATH.
  randomize = pkgs.writeShellScriptBin "wallpaper-randomize" ''
    export ${lib.concatMapStringsSep " " lib.escapeShellArg environment}
    export PATH=${tohru.package}/bin''${PATH:+:$PATH}
    exec ${lib.getExe pkgs.wallpaper-randomize} "$@"
  '';
in
{
  options.wallpaper.launcher.enable = lib.mkEnableOption ''
    the video wallpapers, played by Tohru's wallpaper owner
  '';
  options.wallpaper.still = lib.mkOption {
    type = lib.types.nullOr lib.types.path;
    default = null;
    description = "An image shown on every monitor instead of the video wallpapers.";
  };

  config = lib.mkMerge [
    {
      assertions = [
        {
          assertion = !(cfg.enable && config.wallpaper.still != null);
          message = "wallpaper.still and wallpaper.launcher.enable both draw swaybg wallpapers, which would stack; set only one.";
        }
      ];
    }
    (lib.mkIf cfg.enable {
      home.packages = [ randomize ];

      programs.tohru = {
        systemd.components = lib.mkOptionDefault [ "wallpaper" ];
        settings.wallpaper = {
          enabled = true;
          # The store path itself, so the files the panel lists match the paths the owner plays.
          directory = "${./wallpapers}";
          inherit assignments;
          executable = lib.getExe pkgs.mpvpaper-vk;
          still_executable = lib.getExe pkgs.swaybg;
          # mpvpaper-vk splits these on spaces. The owner passes --no-config, so the high-quality
          # profile mpv.conf used to supply is named here. wallpaper-autopause decides when they
          # play, so nothing plays unseen behind windows or the lock screen. mpv 0.42 left Vulkan
          # out of hwdec=auto, which then decodes through CUDA at almost twice the VRAM.
          options = "loop-file=inf panscan=1.0 no-audio hwdec=vulkan,auto profile=high-quality pause=yes quiet";
        };
      };

      systemd.user.services = {
        tohru-wallpaper.Service.ExecStartPre = "-${lib.getExe randomize} --missing";

        wallpaper-autopause = {
          Unit = {
            Description = "Pause video wallpapers behind windows and the lock screen";
            After = [
              "graphical-session.target"
              "tohru-wallpaper.service"
            ];
            PartOf = [ "graphical-session.target" ];
          };
          Service = {
            ExecStart = lib.getExe pkgs.wallpaper-autopause;
            Environment = environment ++ [ "PATH=${tohru.package}/bin" ];
            Restart = "on-failure";
            RestartSec = 2;
          };
          Install.WantedBy = [ "graphical-session.target" ];
        };
      };
    })
    (lib.mkIf (config.wallpaper.still != null) {
      systemd.user.services = {
        wallpaper-still = {
          Unit = {
            Description = "Still wallpaper on every monitor";
            After = [ "graphical-session.target" ];
            PartOf = [ "graphical-session.target" ];
          };
          Service = {
            ExecStart = "${lib.getExe pkgs.swaybg} --mode fill --image ${config.wallpaper.still}";
            Restart = "on-failure";
            RestartSec = 2;
          };
          Install.WantedBy = [ "graphical-session.target" ];
        };
      };
    })
  ];
}
