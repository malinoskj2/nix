{
  config,
  lib,
  pkgs,
  ...
}:
let
  broker = config.agentBroker;
  cfg = broker.mail;
  socketDir = broker.services.mail.socketDir;
in
{
  options.agentBroker.mail = {
    enable = lib.mkEnableOption "the mail broker, which gives each agent its own Fastmail mailbox and identity";
    agents = lib.mkOption {
      type = lib.types.attrsOf (
        lib.types.submodule {
          options.name = lib.mkOption {
            type = lib.types.str;
            description = "Display name the agent sends as.";
          };
        }
      );
      default = { };
      description = "Agents with a mailbox, by the local part of their address, which is also their bot home's name.";
    };
    ownerLocalParts = lib.mkOption {
      type = lib.types.listOf (lib.types.strMatching "[a-z0-9._+-]+");
      default = [ "jesse" ];
      description = "Local parts, at the mail domain, agents may always send to.";
    };
    ownerAddresses = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      description = "Other addresses agents may always send to.";
    };
    limits = {
      perHour = lib.mkOption {
        type = lib.types.ints.positive;
        default = 10;
      };
      perDay = lib.mkOption {
        type = lib.types.ints.positive;
        default = 40;
      };
      totalPerDay = lib.mkOption {
        type = lib.types.ints.positive;
        default = 100;
      };
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = lib.all (n: builtins.match "[a-z][a-z0-9-]{0,31}" n != null) (lib.attrNames cfg.agents);
        message = "agentBroker.mail.agents names must be lowercase local parts";
      }
    ];

    agentBroker.secrets = {
      fastmail-token-agent = { };
      fastmail-domain-agent = { };
    };

    environment.etc."agent-broker/mail.json".text = builtins.toJSON {
      inherit (cfg) agents;
      inherit (cfg) ownerLocalParts ownerAddresses limits;
      tokenFile = broker.secrets.fastmail-token-agent.path;
      domainFile = broker.secrets.fastmail-domain-agent.path;
    };

    systemd.services.agent-broker-mail.restartTriggers = [
      config.environment.etc."agent-broker/mail.json".source
    ];

    agentBroker.services.mail = {
      description = "Agent mail broker";
      secrets = [
        "fastmail-token-agent"
        "fastmail-domain-agent"
      ];
      path = [ pkgs.agent-mail ];
      script = "exec agent-mail-broker --config /etc/agent-broker/mail.json";
      serviceConfig = {
        Restart = "always";
        RestartSec = 2;
        StateDirectory = "agent-broker-mail";
        StateDirectoryMode = "0700";
      };
    };

    # Made ahead of the service, so a sandbox's mount works before it first starts.
    systemd.tmpfiles.rules = [
      "d ${socketDir}/agent 2750 agent-broker ${broker.socketGroup} -"
    ]
    ++ map (name: "d ${socketDir}/agent/${name} 2750 agent-broker ${broker.socketGroup} -") (
      lib.attrNames cfg.agents
    );

    environment.systemPackages = [ pkgs.agent-mail.client ];
  };
}
