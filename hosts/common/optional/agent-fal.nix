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
    enable = lib.mkEnableOption "the fal broker, which runs allowlisted fal.ai models for agents within spend caps";
    endpoints = lib.mkOption {
      description = ''
        fal endpoint ids agents may call. `price` is the worst-case USD for one unit;
        a request counts `price` times its `unitField` value (1 without one), or fal's own
        estimate when that is higher.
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
          };
        }
      );
      default = {
        "tripo3d/tripo/v2.5/image-to-3d" = {
          description = "Tripo 2.5 image to 3D (GLB); HD texture with style and quad at worst";
          price = 0.5;
        };
        "tripo3d/h3.1/text-to-3d" = {
          description = "Tripo H3.1 text to 3D; HD texture, detailed geometry and quad at worst";
          price = 0.55;
        };
        "fal-ai/meshy/v6/image-to-3d" = {
          description = "Meshy 6 image to 3D (GLB, OBJ, FBX, USDZ)";
          price = 1.2;
        };
        "fal-ai/flux/schnell" = {
          description = "FLUX.1 schnell text to image";
          price = 0.05;
          unitField = "num_images";
          maxUnits = 4;
        };
        "fal-ai/flux-pro/v1.1" = {
          description = "FLUX1.1 pro text to image";
          price = 0.16;
          unitField = "num_images";
          maxUnits = 4;
        };
        "fal-ai/nano-banana" = {
          description = "Nano Banana (Gemini) text to image";
          price = 0.04;
          unitField = "num_images";
          maxUnits = 4;
        };
        "fal-ai/nano-banana/edit" = {
          description = "Nano Banana (Gemini) image editing, from image_urls";
          price = 0.04;
          unitField = "num_images";
          maxUnits = 4;
        };
      };
    };
    limits = {
      perRequestUsd = lib.mkOption {
        type = lib.types.numbers.positive;
        default = 2;
      };
      perDayUsd = lib.mkOption {
        type = lib.types.numbers.positive;
        default = 10;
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
        assertion = lib.all (p: p.price * p.maxUnits <= 1000) (lib.attrValues cfg.endpoints);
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
