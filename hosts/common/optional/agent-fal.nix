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
  allowanceDir = "/run/agent-broker/fal-allowances";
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
    allowances = lib.mkOption {
      description = ''
        Temporary extra budgets the owner grants one worktree's sandboxes. Each gets its own
        socket under `allowanceDirs`, which the sandbox launcher mounts in place of the shared one
        only for a sandbox started in `worktree` or below it. While `since` <= now < `expires`, a
        submit through it skips `limits.perDayUsd` and is held to `budgetUsd` for the whole window,
        counting every submit since `since` through that socket or whose caller said it was in the
        worktree. Every other cap still applies, its spend still counts toward everyone's day, and
        outside the window its socket refuses everything. A shared-socket caller in the worktree is
        held to the budget too while the entry exists. Remove the entry to end it.
      '';
      default = { };
      type = lib.types.attrsOf (
        lib.types.submodule {
          options = {
            worktree = lib.mkOption {
              type = lib.types.strMatching "/[^ ]*[^/]";
              description = "Absolute path of the worktree whose sandboxes get the allowance.";
            };
            budgetUsd = lib.mkOption { type = lib.types.numbers.positive; };
            since = lib.mkOption {
              type = lib.types.strMatching "[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z";
              description = "UTC time from which spend counts against the budget.";
            };
            expires = lib.mkOption {
              type = lib.types.strMatching "[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z";
              description = "UTC time the allowance ends, at most 30 days after `since`.";
            };
          };
        }
      );
    };
    allowanceDirs = lib.mkOption {
      type = lib.types.listOf (
        lib.types.submodule {
          options = {
            worktree = lib.mkOption { type = lib.types.str; };
            dir = lib.mkOption { type = lib.types.str; };
          };
        }
      );
      readOnly = true;
      default = lib.mapAttrsToList (name: a: {
        inherit (a) worktree;
        dir = "${allowanceDir}/${name}";
      }) cfg.allowances;
      description = "Each allowance's socket directory, for the sandbox launcher.";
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
    ]
    ++ lib.mapAttrsToList (name: a: {
      assertion = builtins.match "[a-z0-9][a-z0-9-]{0,47}" name != null && a.budgetUsd <= 100;
      message = "agentBroker.fal.allowances.${name}: names are lowercase and budgets are USD (at most 100)";
    }) cfg.allowances;

    agentBroker.secrets.fal-api-key-agent = { };

    environment.etc."agent-broker/fal.json".text = builtins.toJSON {
      inherit (cfg)
        endpoints
        limits
        outputHosts
        uploadHosts
        ;
      allowances = lib.mapAttrsToList (name: a: {
        inherit name;
        inherit (a)
          worktree
          budgetUsd
          since
          expires
          ;
      }) cfg.allowances;
      keyFile = broker.secrets.fal-api-key-agent.path;
    };

    systemd.services.agent-broker-fal.restartTriggers = [
      config.environment.etc."agent-broker/fal.json".source
    ];

    agentBroker.services.fal = {
      description = "Agent fal.ai broker";
      secrets = [ "fal-api-key-agent" ];
      path = [ pkgs.agent-fal ];
      script = "exec agent-fal-broker --config /etc/agent-broker/fal.json --allowance-dir ${allowanceDir}";
      serviceConfig = {
        ReadWritePaths = [ allowanceDir ];
        Restart = "always";
        RestartSec = 2;
        StateDirectory = "agent-broker-fal";
        StateDirectoryMode = "0700";
      };
    };

    # Kept out of the shared socket directory, which every sandbox mounts.
    systemd.tmpfiles.rules = [
      "d ${allowanceDir} 2750 agent-broker ${broker.socketGroup} -"
    ]
    ++ map (name: "d ${allowanceDir}/${name} 2750 agent-broker ${broker.socketGroup} -") (
      lib.attrNames cfg.allowances
    );

    environment.systemPackages = [ pkgs.agent-fal.client ];
  };
}
