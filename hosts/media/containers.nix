{
  config,
  lib,
  pkgs,
  ...
}:
let
  # `docker system prune` deletes stopped containers, then their images. Voice
  # changer's workers are stopped between sessions and must survive it.
  dockerPrune = pkgs.writeShellApplication {
    name = "docker-prune";
    runtimeInputs = [ config.virtualisation.docker.package ];
    text = builtins.readFile ./docker-prune.sh;
  };
in
{
  # media-stack's containers run as this user. It isn't in the docker group,
  # so a container escape as it can't drive the daemon.
  users = {
    users.media = {
      isSystemUser = true;
      uid = 2000;
      group = "media";
    };
    groups.media.gid = 2000;
  };

  virtualisation.docker = {
    autoPrune.enable = true;
    daemon.settings = {
      no-new-privileges = true;
      # Networks stay out of 192.168.0.0/16, which Caddy's lan_only trusts.
      default-address-pools = [
        {
          base = "172.16.0.0/12";
          size = 24;
        }
      ];
    };
  };

  systemd.services.docker-prune.serviceConfig.ExecStart = lib.mkForce (lib.getExe dockerPrune);

  networking.firewall.allowedTCPPorts = [
    80
    443
    32400
  ];
}
