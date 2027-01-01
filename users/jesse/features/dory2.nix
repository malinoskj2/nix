{
  config,
  lib,
  pkgs,
  ...
}:
let
  settings = import ../../../pkgs/services/dory2/settings.nix;
  dory = pkgs.dory2;
in
{
  home.packages = [ dory.bootstrap ];
  programs.opencode.settings = settings.opencode;

  systemd.user.sockets.dory2 = {
    Unit.Description = "Local Dory 2.0 inference";
    Socket = {
      ListenStream = [
        "127.0.0.1:${toString settings.port}"
        "%t/${settings.socket}"
      ];
      SocketMode = "0600";
      DirectoryMode = "0700";
      RemoveOnStop = true;
    };
    Install.WantedBy = [ "sockets.target" ];
  };

  systemd.user.services.dory2 = {
    Unit = {
      Description = "Lazy Dory 2.0 vLLM inference";
      After = [ "local-models-stage.socket" ];
    };
    Service = {
      ExecStart = lib.getExe dory;
      Environment = [ "MODEL_ROOT=${config.services.local-models.root}" ];
      IPAddressDeny = "any";
      IPAddressAllow = "localhost";
      NoNewPrivileges = true;
      UMask = "0077";
      TimeoutStopSec = 45;
    };
  };
}
