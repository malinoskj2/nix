{
  config,
  lib,
  pkgs,
  ...
}:
let
  broker = config.agentBroker;
  cfg = broker.colab;
  loginDir = "/var/lib/agent-colab-login";
  loginFile = "${loginDir}/login.json";
in
{
  options.agentBroker.colab = {
    enable = lib.mkEnableOption "the Colab broker, which runs agents' jobs on one rented GPU machine";
    project = lib.mkOption {
      type = lib.types.strMatching "[a-z][a-z0-9-]{4,28}[a-z0-9]";
      description = "Google Cloud project of the signed-in account, with the Colab API enabled and no billing account.";
    };
    loginUser = lib.mkOption {
      type = lib.types.str;
      default = "jesse";
      description = "User whose desktop keyring holds the login of the `colab` command.";
    };
    unitsPerDay = lib.mkOption {
      type = lib.types.nullOr lib.types.numbers.positive;
      default = null;
      description = ''
        Compute units after which no further job starts in a UTC day, or null for no limit. A job
        that is already running may go past it.
      '';
    };
    gpus = lib.mkOption {
      type = lib.types.attrsOf lib.types.numbers.positive;
      default = {
        L4 = 3;
        G4 = 6;
        A100 = 10;
      };
      description = "GPUs jobs may ask for, with the compute units an hour to count when Google doesn't report the rate.";
    };
    resultDays = lib.mkOption {
      type = lib.types.ints.positive;
      default = 7;
      description = "Days the broker keeps a result, and a large file that no job uses.";
    };
    maxResultGiB = lib.mkOption {
      type = lib.types.ints.positive;
      default = 20;
      description = "Room for all results together. The oldest are dropped first.";
    };
    maxFileGiB = lib.mkOption {
      type = lib.types.ints.positive;
      default = 10;
      description = "Room for the jobs' code, inputs and large files together.";
    };
    machineHosts = lib.mkOption {
      type = lib.types.listOf (lib.types.strMatching "[a-z0-9.-]+");
      default = [
        "googleusercontent.com"
        "colab.dev"
      ];
      description = "Hosts, with their subdomains, the address Google gives for a machine may be on.";
    };
  };

  config = lib.mkIf cfg.enable {
    environment.etc."agent-broker/colab.json".text = builtins.toJSON {
      inherit loginFile;
      inherit (cfg)
        project
        unitsPerDay
        gpus
        resultDays
        machineHosts
        ;
      maxResultBytes = cfg.maxResultGiB * 1024 * 1024 * 1024;
      maxFileBytes = cfg.maxFileGiB * 1024 * 1024 * 1024;
    };

    systemd.services.agent-broker-colab.restartTriggers = [
      config.environment.etc."agent-broker/colab.json".source
    ];

    agentBroker.services.colab = {
      description = "Agent Colab broker";
      path = [ pkgs.agent-colab ];
      script = "exec agent-colab-broker --config /etc/agent-broker/colab.json";
      serviceConfig = {
        Restart = "always";
        RestartSec = 2;
        StateDirectory = "agent-broker-colab";
        StateDirectoryMode = "0700";
        MemoryMax = "2G";
      };
    };

    # The user writes and only the broker's group reads. The set-group-ID bit gives each new login
    # that group. No sandbox mounts this directory.
    systemd.tmpfiles.rules = [ "d ${loginDir} 2750 ${cfg.loginUser} agent-broker -" ];

    systemd.user.services.agent-colab-login = {
      description = "Hand the desktop's Colab login to the Colab broker";
      unitConfig.ConditionUser = cfg.loginUser;
      serviceConfig = {
        Type = "oneshot";
        ExecStart = "${lib.getExe pkgs.agent-colab.login} ${loginFile}";
        TimeoutStartSec = "1min";
        MemoryMax = "128M";
        TasksMax = 32;
      };
    };

    systemd.user.timers.agent-colab-login = {
      description = "Refresh the Colab broker's login";
      unitConfig.ConditionUser = cfg.loginUser;
      timerConfig.OnCalendar = "*:0/5";
      wantedBy = [ "timers.target" ];
    };

    environment.systemPackages = [ pkgs.agent-colab.client ];
  };
}
