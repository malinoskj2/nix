{
  config,
  lib,
  pkgs,
  ...
}:
{
  home.packages = [ pkgs.media-gallery ];

  systemd.user = {
    # Agents publish galleries to this hub, so their links outlive the agent and its sandbox.
    # They also choose what it opens, so it runs in a jail that holds only the folders listed here,
    # read-only, and its own state.
    services.media-gallery = {
      Unit = {
        Description = "Media gallery hub";
        Wants = [ "media-gallery-orca.socket" ];
        After = [ "media-gallery-orca.socket" ];
      };
      Service = {
        ExecStart = lib.escapeShellArgs [
          (lib.getExe' pkgs.media-gallery "media-gallery-hub")
          "8070"
          "/mnt/media/home-overflow"
          "%h/projects"
          "%h/orca/workspaces"
          "%h/nix"
          "%h/.orca/bots"
        ];
        Restart = "always";
        RestartSec = 5;
        StateDirectory = "media-gallery-reviews";
        StateDirectoryMode = "0700";
        NoNewPrivileges = true;
      };
      Install.WantedBy = [ "default.target" ];
    };

    # Asks Orca the two read-only questions project reviews need, since the jail has no access to Orca.
    sockets.media-gallery-orca = {
      Unit.Description = "Orca lookups for the media gallery hub";
      Socket = {
        ListenStream = "%t/media-gallery-orca/lookup.sock";
        SocketMode = "0600";
        DirectoryMode = "0700";
        Accept = true;
        MaxConnections = 16;
      };
      Install.WantedBy = [ "sockets.target" ];
    };
    services."media-gallery-orca@" = {
      Unit = {
        Description = "Orca lookup for the media gallery hub";
        CollectMode = "inactive-or-failed";
      };
      Service = {
        ExecStart = "${lib.getExe pkgs.media-gallery} _orca";
        Environment = "MEDIA_GALLERY_REVIEW_ORCA=${config.home.profileDirectory}/bin/orca-ide";
        StandardInput = "socket";
        StandardOutput = "socket";
        StandardError = "journal";
        RuntimeMaxSec = 30;
      };
    };
  };
}
