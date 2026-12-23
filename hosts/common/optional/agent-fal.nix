{
  config,
  lib,
  pkgs,
  ...
}:
let
  broker = config.agentBroker;
  cfg = broker.fal;
  hostName = lib.types.strMatching "[a-z0-9.-]+";
in
{
  options.agentBroker.fal = {
    enable = lib.mkEnableOption "the fal broker, which runs fal.ai models for agents within spend caps";
    endpoints = lib.mkOption {
      description = ''
        Known prices of fal endpoints. A request to one counts `price`, the worst case of
        the options it leaves at their defaults, plus each matching surcharge, times its
        `unitField` value (1 without one), or fal's own estimate when that is higher.
        Agents may call any other endpoint that fal's estimate can price.
      '';
      type = lib.types.attrsOf (
        lib.types.submodule {
          options = {
            description = lib.mkOption {
              type = lib.types.str;
              default = "";
            };
            price = lib.mkOption { type = lib.types.numbers.positive; };
            unitField = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "Input field that multiplies the price, such as num_images.";
            };
            maxUnits = lib.mkOption {
              type = lib.types.ints.positive;
              default = 1;
            };
            surcharges = lib.mkOption {
              default = [ ];
              description = ''
                Extra cost when a request sets any of `fields` to a value other than false, null,
                0, "" or [], and, with `values`, only to one of them (case-insensitive). A list
                value counts once, or per matching item with `perItem`.
              '';
              type = lib.types.listOf (
                lib.types.submodule {
                  options = {
                    fields = lib.mkOption { type = lib.types.nonEmptyListOf lib.types.str; };
                    values = lib.mkOption {
                      type = lib.types.nullOr (lib.types.nonEmptyListOf lib.types.str);
                      default = null;
                    };
                    add = lib.mkOption { type = lib.types.numbers.positive; };
                    perItem = lib.mkOption {
                      type = lib.types.bool;
                      default = false;
                    };
                  };
                }
              );
            };
          };
        }
      );
      default = import ./agent-fal-endpoints.nix;
    };
    limits = {
      perRequestUsd = lib.mkOption {
        type = lib.types.numbers.positive;
        default = 10;
      };
      perDayUsd = lib.mkOption {
        type = lib.types.numbers.positive;
        default = 50;
        description = "Spend across every agent in a UTC day, counting unclear submits.";
      };
      perDayRequests = lib.mkOption {
        type = lib.types.ints.positive;
        default = 60;
      };
    };
    outputHosts = lib.mkOption {
      type = lib.types.listOf hostName;
      default = [
        "fal.media"
        "fal.run"
        "fal.ai"
      ];
      description = "Hosts, with their subdomains, the broker downloads outputs from, over HTTPS and without the key.";
    };
    uploadHosts = lib.mkOption {
      type = lib.types.listOf hostName;
      default = [
        "fal.media"
        "fal.run"
        "fal.ai"
      ];
      description = "Hosts fal's presigned upload URLs may point at.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = lib.all (
          p: (p.price + lib.foldl' (sum: s: sum + s.add) 0 p.surcharges) * p.maxUnits <= 1000
        ) (lib.attrValues cfg.endpoints);
        message = "agentBroker.fal.endpoints prices look wrong: they are USD per unit";
      }
    ];

    agentBroker.secrets.fal-api-key-agent = { };

    environment.etc."agent-broker/fal.json".text = builtins.toJSON {
      inherit (cfg)
        endpoints
        limits
        outputHosts
        uploadHosts
        ;
      keyFile = broker.secrets.fal-api-key-agent.path;
    };

    systemd.services.agent-broker-fal.restartTriggers = [
      config.environment.etc."agent-broker/fal.json".source
    ];

    agentBroker.services.fal = {
      description = "Agent fal.ai broker";
      secrets = [ "fal-api-key-agent" ];
      path = [ pkgs.agent-fal ];
      script = "exec agent-fal-broker --config /etc/agent-broker/fal.json";
      serviceConfig = {
        Restart = "always";
        RestartSec = 2;
        StateDirectory = "agent-broker-fal";
        StateDirectoryMode = "0700";
      };
    };

    environment.systemPackages = [ pkgs.agent-fal.client ];
  };
}
