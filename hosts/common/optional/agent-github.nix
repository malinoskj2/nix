{
  config,
  lib,
  pkgs,
  ...
}:
let
  broker = config.agentBroker;
  cfg = broker.github;
  socketDir = broker.services.github.socketDir;
  roles = [
    "tohru"
    "kanna"
    "elma"
    "lucoa"
    "chad"
  ];
  repoType = lib.types.strMatching "[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+";
  keyName = bot: "github-app-${bot}-key";
  # A bot's key is declared only once its App exists, so an unconfigured bot has no missing secret.
  configured = lib.filterAttrs (_: bot: bot.appId != null) cfg.bots;
in
{
  options.agentBroker.github = {
    enable = lib.mkEnableOption "the GitHub broker, which gives each bot its own GitHub App identity";
    ownerUserId = lib.mkOption {
      type = lib.types.nullOr lib.types.ints.positive;
      default = null;
      description = "The owner's numeric GitHub user ID. Only this ID's text is an instruction.";
    };
    ownerLogin = lib.mkOption {
      type = lib.types.str;
      default = "malinoskj2";
      description = "Display only; trust is decided by ownerUserId.";
    };
    ownerNames = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      example = [
        "Ada"
        "Lovelace"
      ];
      description = ''
        The owner's names, matched as whole words. The broker refuses a bot's GitHub text that
        contains one, or ownerUserId, and replaces them in the item issues `issue sync` writes.
      '';
    };
    bots = lib.mkOption {
      type = lib.types.attrsOf (
        lib.types.submodule (
          { name, ... }:
          {
            options = {
              slug = lib.mkOption {
                type = lib.types.str;
                default =
                  let
                    manifest = ../../../pkgs/services/agent-github/manifests/${name}.json;
                  in
                  if builtins.pathExists manifest then (lib.importJSON manifest).name else "${name}-bot";
              };
              appId = lib.mkOption {
                type = lib.types.nullOr lib.types.ints.positive;
                default = null;
              };
              installationId = lib.mkOption {
                type = lib.types.nullOr lib.types.ints.positive;
                default = null;
              };
              botUserId = lib.mkOption {
                type = lib.types.nullOr lib.types.ints.positive;
                default = null;
                description = "The App's bot user ID (`GET /users/<slug>[bot]`), which the trust filter matches.";
              };
              repos = lib.mkOption {
                type = lib.types.listOf repoType;
                default = [ ];
                description = "owner/name of the repositories this bot acts on. The App's installation must cover them too.";
              };
            };
          }
        )
      );
      default = { };
      description = "Bots with a GitHub App, by their bot home's name.";
    };
    clones = lib.mkOption {
      type = lib.types.attrsOf (lib.types.strMatching "/.*");
      default = { };
      example = {
        "malinoskj2/social-hub" = "/home/jesse/projects/social-hub";
      };
      description = ''
        The host's main clone of each owner/name. Writes to a repository run only when its
        clone's `.git/config` sets `agent.github` to true (`git config --local agent.github true`);
        a repository missing here stays on the local flow. The broker gets each clone's `.git`
        directory read-only.
      '';
    };
    evidence = {
      repo = lib.mkOption {
        type = lib.types.nullOr repoType;
        default = null;
        description = "Private repository the broker writes Elma's and Lucoa's evidence to.";
      };
      writer = lib.mkOption {
        type = lib.types.enum roles;
        default = "tohru";
        description = "Bot whose App writes evidence, with a contents: write token minted for the evidence repository alone.";
      };
    };
    pollInterval = lib.mkOption {
      type = lib.types.ints.unsigned;
      default = 3600;
      description = "Seconds between the broker's backstop polls of every repository; 0 polls only on demand.";
    };
    requiredChecks = lib.mkOption {
      type = lib.types.listOf (
        lib.types.either lib.types.str (
          lib.types.submodule {
            options = {
              name = lib.mkOption {
                type = lib.types.str;
                description = "Check run name.";
              };
              appId = lib.mkOption {
                type = lib.types.nullOr lib.types.ints.positive;
                default = null;
                description = "App whose check run counts, such as 15368 for GitHub Actions; null only for a bot's own check.";
              };
            };
          }
        )
      );
      default = [ "kanna/review" ];
      example = [
        "kanna/review"
        {
          name = "ci";
          appId = 15368;
        }
      ];
      description = "Checks that must have succeeded at the pull request's head before Tohru's merge. A bare name counts only for the bot whose check has that name; any other check needs the App it must come from, or merges fail closed.";
    };
    protectedBranches = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [
        "main"
        "master"
      ];
      description = "Branches Tohru's push never updates, besides each repository's default branch.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = lib.all (name: lib.elem name roles) (lib.attrNames cfg.bots);
        message = "agentBroker.github.bots must be among ${lib.concatStringsSep ", " roles}";
      }
      {
        assertion = cfg.evidence.repo == null || cfg.bots ? ${cfg.evidence.writer};
        message = "agentBroker.github.evidence.writer must be a configured bot";
      }
      {
        assertion = lib.all (repo: builtins.match "[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+" repo != null) (
          lib.attrNames cfg.clones
        );
        message = "agentBroker.github.clones must be keyed by owner/name";
      }
      {
        assertion = lib.all (bot: bot.appId == null || bot.installationId != null) (
          lib.attrValues cfg.bots
        );
        message = "a bot with an appId needs its installationId too";
      }
    ];

    agentBroker.secrets = lib.mapAttrs' (name: _: lib.nameValuePair (keyName name) { }) configured;

    environment.etc."agent-broker/github.json".text = builtins.toJSON {
      inherit (cfg)
        ownerUserId
        ownerLogin
        ownerNames
        pollInterval
        protectedBranches
        clones
        ;
      requiredChecks = map (
        check: if lib.isString check then check else lib.filterAttrs (_: v: v != null) check
      ) cfg.requiredChecks;
      evidence = if cfg.evidence.repo == null then null else cfg.evidence;
      bots = lib.mapAttrs (
        name: bot:
        lib.filterAttrs (_: v: v != null) {
          inherit (bot)
            slug
            appId
            installationId
            botUserId
            repos
            ;
          keyFile = if bot.appId == null then null else broker.secrets.${keyName name}.path;
        }
      ) cfg.bots;
    };

    systemd.services.agent-broker-github.restartTriggers = [
      config.environment.etc."agent-broker/github.json".source
    ];

    agentBroker.services.github = {
      description = "Agent GitHub App broker";
      secrets = map keyName (lib.attrNames configured);
      path = [ pkgs.agent-github ];
      script = "exec agent-github-broker --config /etc/agent-broker/github.json";
      serviceConfig = {
        Restart = "always";
        RestartSec = 2;
        StateDirectory = "agent-broker-github";
        StateDirectoryMode = "0700";
        # An empty /home with only each declared clone's .git, read-only; a missing one is skipped.
        ProtectHome = "tmpfs";
        BindReadOnlyPaths = map (clone: "-${clone}/.git") (lib.attrValues cfg.clones);
      };
    };

    # Made ahead of the service, so a sandbox's mount works before it first starts.
    systemd.tmpfiles.rules = [
      "d ${socketDir}/agent 2750 agent-broker ${broker.socketGroup} -"
    ]
    ++ map (name: "d ${socketDir}/agent/${name} 2750 agent-broker ${broker.socketGroup} -") (
      lib.attrNames cfg.bots
    );

    environment.systemPackages = [ pkgs.agent-github ];
  };
}
