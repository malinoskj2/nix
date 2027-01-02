{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.agentBroker.vault;
  broker = config.agentBroker;
  service = broker.services.vault;
  user = "agent-vault";
  browserUser = "agent-vault-browser";
  browserDir = "/run/agent-vault-browser";
  recipientDir = "/run/agent-vault-host-recipient";
  recipient = "${recipientDir}/recipient";
  names = lib.escapeShellArgs cfg.agents;
  hostRecipient = pkgs.writeShellApplication {
    name = "agent-vault-host-recipient";
    runtimeInputs = [
      pkgs.age
      pkgs.coreutils
    ];
    text = ''
      pending=$(mktemp "${recipientDir}/recipient.XXXXXX")
      trap 'rm -f -- "$pending"' EXIT
      age-keygen -y ${lib.escapeShellArg config.secrets.keyFile} > "$pending"
      chmod 0444 "$pending"
      mv -T -- "$pending" ${recipient}
    '';
  };
  viewer = pkgs.writeShellApplication {
    name = "agent-vault-view";
    runtimeInputs = [ pkgs.tigervnc ];
    text = ''
      case ''${1:-} in
        -h | --help)
          echo 'Usage: agent-vault-view BOT'
          echo
          echo "Opens the named bot's vault browser, to finish a sign-in by hand. Example: agent-vault-view kanna"
          exit
          ;;
      esac
      if [[ $# != 1 || ! $1 =~ ^[a-z][a-z0-9-]{0,31}$ ]]; then
        echo "agent-vault-view: give one bot's name; see agent-vault-view --help" >&2
        exit 2
      fi
      exec vncviewer "${browserDir}/views/$1.vnc"
    '';
  };
in
{
  imports = [ ./agent-broker.nix ];

  options.agentBroker.vault = {
    enable = lib.mkEnableOption "the agent credential vault and brokered browsers";
    agents = lib.mkOption {
      type = lib.types.listOf (lib.types.strMatching "[a-z][a-z0-9-]{0,31}");
      default = lib.attrNames (broker.mail.agents or { });
      description = "Bot home names with a vault namespace and browser.";
    };
    viewers = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      description = "Host users who can operate the browsers' displays.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = cfg.agents == lib.unique cfg.agents;
        message = "agentBroker.vault.agents must contain unique bot names";
      }
    ];
    users.users.${user} = {
      isSystemUser = true;
      group = user;
    };
    users.users.${browserUser} = {
      isSystemUser = true;
      group = browserUser;
    };
    users.groups.${user} = { };
    users.groups.${browserUser}.members = cfg.viewers;

    environment.systemPackages = [
      pkgs.agent-vault
      viewer
    ];
    agentBroker.services.vault = {
      description = "Agent credential vault";
      socketOwner = user;
      path = [ pkgs.agent-vault.broker ];
      script = "exec agent-vault-broker /var/lib/agent-broker-vault ${service.socketDir} ${recipient} ${names}";
      serviceConfig = {
        User = user;
        Group = user;
        StateDirectory = "agent-broker-vault";
        StateDirectoryMode = "0700";
        InaccessiblePaths = [
          (dirOf config.secrets.file)
          (dirOf config.secrets.keyFile)
        ];
        RestrictAddressFamilies = [ "AF_UNIX" ];
        Restart = "on-failure";
        RestartSec = 2;
      };
    };
    systemd.services.agent-broker-vault = {
      after = [
        "agent-vault-host-recipient.service"
        "agent-vault-browser.service"
      ];
      requires = [ "agent-vault-host-recipient.service" ];
      wants = [ "agent-vault-browser.service" ];
      unitConfig.ConditionPathExists = config.secrets.keyFile;
    };
    systemd.services.agent-vault-host-recipient = {
      description = "Publish the host's public age recipient for the agent vault";
      after = [ "systemd-tmpfiles-setup.service" ];
      unitConfig.ConditionPathExists = config.secrets.keyFile;
      serviceConfig = {
        Type = "oneshot";
        ExecStart = lib.getExe hostRecipient;
        ProtectSystem = "strict";
        ReadWritePaths = [ recipientDir ];
      };
    };
    systemd.tmpfiles.rules = [
      "d ${recipientDir} 0755 root root -"
      "d ${service.socketDir}/agent 2750 ${user} ${broker.socketGroup} -"
    ]
    ++ map (bot: "d ${service.socketDir}/agent/${bot} 2750 ${user} ${broker.socketGroup} -") cfg.agents;

    systemd.services.agent-vault-browser = {
      description = "Agent vault browsers";
      wantedBy = [ "multi-user.target" ];
      path = [
        pkgs.agent-vault.browser
        pkgs.getent
        pkgs.coreutils
      ];
      script = ''
        read -r browser_control_group < <(getent group ${user} | cut -d: -f3)
        export AGENT_VAULT_CONTROL_GID="$browser_control_group"
        exec agent-vault-browser /var/lib/agent-vault-browser ${browserDir} ${names}
      '';
      serviceConfig = {
        User = browserUser;
        Group = browserUser;
        SupplementaryGroups = [ user ];
        RuntimeDirectory = "agent-vault-browser";
        RuntimeDirectoryMode = "0755";
        StateDirectory = browserUser;
        StateDirectoryMode = "0700";
        Environment = "HOME=/var/lib/agent-vault-browser";
        PrivateTmp = true;
        ProtectHome = true;
        ProtectSystem = "strict";
        NoNewPrivileges = true;
        KillMode = "mixed";
        TimeoutStopSec = 40;
        UMask = "0077";
        Restart = "on-failure";
        RestartSec = 2;
      };
    };
  };
}
