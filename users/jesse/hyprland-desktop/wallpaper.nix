{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.wallpaper.launcher;
in
{
  options.wallpaper.launcher.enable = lib.mkEnableOption ''
    playing the video wallpapers from systemd units
  '';
  options.wallpaper.still = lib.mkOption {
    type = lib.types.nullOr lib.types.path;
    default = null;
    description = "An image shown on every monitor instead of the video wallpapers.";
  };

  config = lib.mkMerge [
    (lib.mkIf cfg.enable {
      home.packages = [ pkgs.wallpaper-randomize ];

      # A linked directory rather than linked files, so the videos are regular files to find.
      home.file.".wallpapers/video".source = ./wallpapers;

      systemd.user.services = {
        wallpaper-autopause = {
          Unit = {
            Description = "Pause video wallpapers behind windows and the lock screen";
            After = [ "graphical-session.target" ];
            PartOf = [ "graphical-session.target" ];
          };
          Service = {
            ExecStart = lib.getExe pkgs.wallpaper-autopause;
            Restart = "on-failure";
            RestartSec = 2;
          };
          Install.WantedBy = [ "graphical-session.target" ];
        };

        wallpaper-outputs = {
          Unit = {
            Description = "Run a video wallpaper on every connected monitor";
            After = [ "graphical-session.target" ];
            PartOf = [ "graphical-session.target" ];
            # Restarting it gives every monitor a new video, which a Home Manager switch shouldn't.
            X-SwitchMethod = "keep-old";
          };
          Service = {
            ExecStart = lib.getExe pkgs.wallpaper-outputs;
            Restart = "on-failure";
            RestartSec = 2;
          };
          Install.WantedBy = [ "graphical-session.target" ];
        };

        "wallpaper@" = {
          Unit = {
            Description = "Video wallpaper on %i";
            After = [ "wallpaper-outputs.service" ];
            BindsTo = [ "wallpaper-outputs.service" ];
            StartLimitIntervalSec = 60;
            StartLimitBurst = 10;
            X-SwitchMethod = "keep-old";
          };
          Service = {
            # %i, not %I: unescaping would turn DP-2 into DP/2.
            ExecStart = "${lib.getExe pkgs.wallpaper-play} %i";
            # mpvpaper exits successfully when it's killed, so only a stop from systemd ends it.
            Restart = "always";
            RestartSec = 2;
          };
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
