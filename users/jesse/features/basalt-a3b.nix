{
  config,
  lib,
  pkgs,
  ...
}:
let
  models = config.services.local-models;
  caches = lib.concatStringsSep ":" (
    map (tier: "${models.stores.${tier.store}}/tier-cache") (lib.attrValues models.cacheTiers)
  );
in
{
  home.packages = [ pkgs.basalt-a3b ];

  programs.opencode.settings = builtins.fromJSON (
    builtins.readFile ../../../pkgs/basalt-a3b/opencode.json
  );

  systemd.user.services.basalt-a3b = {
    Unit = {
      Description = "Lazy scheduled Basalt A3B uncensored (loopback 8742)";
      After = [ "local-models-stage.socket" ];
      StartLimitIntervalSec = 120;
      StartLimitBurst = 3;
    };
    Service = {
      ExecStart = "${pkgs.basalt-a3b}/bin/basalt-a3b";
      Environment = [
        "MODEL_ROOT=${models.root}"
        "BASALT_A3B_SSD_ROOTS=${caches}"
      ];
      Restart = "on-failure";
      RuntimeDirectory = "basalt-a3b";
      RuntimeDirectoryMode = "0700";
      RestartSec = 5;
      KillMode = "control-group";
      TimeoutStopSec = 45;
      UMask = "0077";
    };
    Install.WantedBy = [ "default.target" ];
  };

  # Sandboxes mount only this socket's directory, read-only. The bridge adds the key, so the
  # sandboxes never read it, and forwards only inference routes to the listener above.
  systemd.user.sockets.basalt-a3b-bridge = {
    Unit.Description = "Basalt A3B inference for agent sandboxes";
    Socket = {
      ListenStream = "%t/basalt-a3b-bridge/http.sock";
      SocketMode = "0600";
      DirectoryMode = "0700";
      RemoveOnStop = true;
    };
    Install.WantedBy = [ "sockets.target" ];
  };

  systemd.user.services.basalt-a3b-bridge = {
    Unit = {
      Description = "Forward sandbox inference requests to Basalt A3B";
      Requires = [ "basalt-a3b-bridge.socket" ];
      After = [ "basalt-a3b-bridge.socket" ];
    };
    Service = {
      ExecStart = "${pkgs.basalt-a3b}/bin/basalt-a3b bridge";
      Restart = "on-failure";
      RestartSec = 5;
      NoNewPrivileges = true;
      MemoryMax = "512M";
      TasksMax = 32;
      UMask = "0077";
    };
  };
}
