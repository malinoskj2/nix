{
  config,
  inputs,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.secrets;
  helper = cfg.unlock.helper;
  pamExec = "${config.security.pam.package}/lib/security/pam_exec.so";
  # Display managers whose PAM service nixpkgs builds from login's stack rather than its own.
  displayManagerPam = lib.filter (service: service != null) [
    (if config.services.greetd.enable then "greetd" else null)
    (if config.services.displayManager.gdm.enable then "gdm-password" else null)
  ];
  # /etc/pam.d comes from `text`, which only defaults to the rendered rules, so both are checked.
  # An early exit is checked in the text alone: every enabled rule ends up there unless `text`
  # is overridden, and then the text is what PAM runs.
  loginStack =
    service:
    let
      svc = config.security.pam.services.${service};
      ruleRunsLogin =
        stack:
        lib.any (rule: rule.enable && rule.modulePath == "login") (lib.attrValues svc.rules.${stack});
      lines = lib.splitString "\n" (if svc.text == null then "" else svc.text);
      textRunsLogin =
        stack: lib.any (line: builtins.match "${stack} (substack|include) login( .*)?" line != null) lines;
      authControls = lib.concatMap (
        line:
        let
          m = builtins.match "auth (\\[[^]]*]|[^ ]+) ([^ ]+).*" line;
        in
        lib.optional (m != null) {
          control = lib.elemAt m 0;
          login = lib.elemAt m 1 == "login";
        }
      ) lines;
      beforeLogin = lib.take (lib.lists.findFirstIndex (rule: rule.login) 0 authControls) authControls;
      # sufficient, include, substack and bracketed controls can end the stack or skip the login
      # substack before the unlock hook in it runs.
      noEarlyExit = lib.all (
        rule:
        lib.elem rule.control [
          "required"
          "requisite"
          "optional"
        ]
      ) beforeLogin;
    in
    {
      rules = ruleRunsLogin "auth" && ruleRunsLogin "session";
      textAuth = textRunsLogin "auth";
      textSession = textRunsLogin "session";
      inherit noEarlyExit;
    };
  # A service hooked on its own puts the hook beside pam_unix, or beside its login substack when
  # it has no pam_unix rule, as greetd and GDM don't.
  anchorOrder =
    service: stack:
    let
      rules = config.security.pam.services.${service}.rules.${stack};
    in
    if rules.unix.enable or false then
      rules.unix.order
    else if rules ? login then
      rules.login.order
    else
      throw "secrets.unlock.pamServices: ${service} has neither a pam_unix nor a login ${stack} rule to hook beside";
  manifest = config.system.build.sops-nix-manifest;
  agentsDir = "/run/secrets-agents";
  storeSecrets = lib.filterAttrs (_: s: s.sopsFile == cfg.file) config.sops.secrets;
  keys = lib.mapAttrsToList (_: s: s.key) storeSecrets;
  # sops-install-secrets joins the name onto /run/secrets, so it must stay one plain component.
  badNames = lib.filter (name: builtins.match "[A-Za-z0-9_-]+" name == null) (
    lib.attrNames storeSecrets
  );
  noncanonical = lib.attrNames (
    lib.filterAttrs (name: s: s.name != name || s.path != "/run/secrets/${name}") storeSecrets
  );
  # Each host consumer waits for every secret that names it.
  hostConsumers = lib.zipAttrs (
    lib.concatLists (
      lib.mapAttrsToList (
        _: s: map (unit: { ${lib.removeSuffix ".service" unit} = s.path; }) s.restartUnits
      ) cfg.host
    )
  );

  withdrawLib = ''
    manifest=${manifest}
    file=${lib.escapeShellArg cfg.file}

    # Deletes the named secrets from every sops-nix generation and stops their consumers.
    withdraw() {
      local names name unit
      names=$(printf '%s\n' "$@" | jq -R . | jq -cs .)
      while read -r unit; do
        # --no-block: consumers are ordered after this unit, whose job is still running.
        systemctl stop --no-block "$unit" || true
      done < <(jq -r --argjson names "$names" \
        '[.secrets[] | select(.name as $n | $names | index($n)) | .restartUnits[]] | unique[]' "$manifest")
      for name in "$@"; do
        rm -f -- /run/secrets.d/*/"$name"
      done
    }

    withdraw_app_env() {
      rm -rf -- /run/secrets.d/*/app-env
    }

    # Empties the agent mirror, but keeps the directory each sandbox mounts.
    withdraw_agents() {
      ${lib.optionalString (cfg.agents.owner != null) ''
        if [[ -d ${agentsDir} && ! -L ${agentsDir} ]]; then
          find ${agentsDir} -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
        fi
      ''}
      :
    }

    store_names() {
      jq -r --arg file "$file" '.secrets[] | select(.sopsFile == $file) | .name' "$manifest"
    }
  '';

  # A missing key or file withdraws every secret and skips deployment, instead of failing the switch.
  storeReady = pkgs.writeShellApplication {
    name = "secrets-ready";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.findutils
      pkgs.jq
      config.systemd.package
    ];
    text = ''
      ${withdrawLib}
      key=${lib.escapeShellArg cfg.keyFile}
      problem=
      [[ -s $key ]] || problem="no decryption key at $key"
      [[ -s $file ]] || problem="no encrypted file at $file"
      if [[ -n $problem ]]; then
        echo "secrets: $problem; every secret is withdrawn and its consumers stopped" >&2
        mapfile -t names < <(store_names)
        withdraw "''${names[@]}"
        withdraw_app_env
        withdraw_agents
        exit 1
      fi
    '';
  };

  # sops keeps key names in plaintext, so this finds the declared secrets missing
  # from the file without decrypting it, and deploys the rest.
  install = pkgs.writeShellApplication {
    name = "secrets-install";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.findutils
      pkgs.jq
      pkgs.sops
      pkgs.yq-go
      config.systemd.package
    ];
    text = ''
      ${withdrawLib}
      owner=${lib.escapeShellArg (if cfg.appEnv.owner == null then "" else cfg.appEnv.owner)}
      present=$(yq -o json 'keys' "$file")
      entries='[]'
      if [[ -n $owner ]] && jq -e 'index("app-env")' <<<"$present" >/dev/null; then
        # The registry only lists app profiles, so this decrypts no value.
        registry=$(SOPS_AGE_KEY_FILE=${lib.escapeShellArg cfg.keyFile} sops decrypt --extract '["app-env"]' "$file") ||
          { echo "secrets: couldn't decrypt the app env registry; no app env variables are deployed" >&2; registry='[]'; }
        classified=$(jq -c -L ${pkgs.secret.jqLib} --argjson registry "$registry" --slurpfile manifest "$manifest" \
          'include "app-env"; [app_env(.; $registry; [$manifest[0].secrets[] | .key, .name])]' <<<"$present")
        jq -r '.[] | select(.skip) | "secrets: \(.name) is not deployed as an app env variable: \(.skip)"' <<<"$classified" >&2
        entries=$(jq -c --arg file "$file" --arg owner "$owner" '[.[] | select(.skip | not)
          | ("app-env/\(.app)/\(.profile)/\(.var)") as $name
          | {name: $name, key: .name, path: "/run/secrets/\($name)", owner: $owner, uid: 0, group: "root", gid: 0,
             mode: "0400", format: "yaml", sopsFile: $file, sopsFileHash: "", restartUnits: [], reloadUnits: [],
             neededForUsers: false}]' <<<"$classified")
      fi
      mapfile -t missing < <(jq -r --arg file "$file" --argjson present "$present" \
        '.secrets[] | select(.sopsFile == $file and (.key as $k | $present | index($k) | not)) | .name' "$manifest")
      if ((''${#missing[@]})); then
        echo "secrets: $file lacks ''${missing[*]}; only they stay undeployed, and their consumers stopped" >&2
        withdraw "''${missing[@]}"
      fi
      dir=$(mktemp -d /run/secrets-manifest.XXXXXX)
      trap 'rm -rf "$dir"' EXIT
      jq --arg file "$file" --argjson present "$present" --argjson entries "$entries" \
        '.secrets |= map(select(.sopsFile != $file or (.key as $k | $present | index($k)))) + $entries' \
        "$manifest" >"$dir/manifest.json"
      ${config.sops.package}/bin/sops-install-secrets "$dir/manifest.json"
      current=$(readlink -f /run/secrets)
      # Earlier generations would keep variables removed since.
      for generation in /run/secrets.d/*; do
        [[ $generation == "$current" ]] || rm -rf -- "$generation/app-env"
      done
      # sops-install-secrets makes parent directories root:keys 0751, which the owner can't list.
      if [[ -d $current/app-env ]]; then
        find "$current/app-env" -mindepth 2 -maxdepth 2 -type d -exec chown "$owner:root" {} + -exec chmod 0500 {} +
      fi
    '';
  };

  hostSecretType = lib.types.submodule (
    { name, ... }:
    {
      options = {
        key = lib.mkOption {
          type = lib.types.strMatching "[A-Za-z0-9_-]+";
          default = name;
          description = "Top-level key holding this secret in the encrypted file.";
        };
        owner = lib.mkOption {
          type = lib.types.str;
          description = "User the decrypted file belongs to.";
        };
        group = lib.mkOption {
          type = lib.types.str;
          default = "root";
        };
        mode = lib.mkOption {
          type = lib.types.strMatching "0?[0-7][0-7]0";
          default = "0400";
          description = "File mode; other users never get access.";
        };
        restartUnits = lib.mkOption {
          type = lib.types.listOf (lib.types.strMatching ".+\\.service");
          default = [ ];
          description = "Services that read the secret. They start only once every secret naming them is deployed, restart when one changes, and stop when one is withdrawn.";
        };
        path = lib.mkOption {
          type = lib.types.str;
          readOnly = true;
          default = config.sops.secrets.${name}.path;
          description = "Where the decrypted value appears.";
        };
      };
    }
  );
in
{
  imports = [ inputs.sops-nix.nixosModules.sops ];

  options.secrets = {
    file = lib.mkOption {
      type = lib.types.str;
      default = "/var/lib/secrets/secrets.yaml";
      description = "The host's sops-encrypted secrets. It lives outside every repository and the store.";
    };
    keyFile = lib.mkOption {
      type = lib.types.str;
      default = if cfg.unlock.enable then "/run/secrets-key/key.txt" else "/var/lib/sops-nix/key.txt";
      defaultText = lib.literalMD "on a ramfs while unlocked, or `/var/lib/sops-nix/key.txt` without `unlock`";
      description = "The host's root-only age identity.";
    };
    unlock = {
      enable = lib.mkEnableOption "keeping the host key wrapped with a user's login password, unwrapped at login";
      user = lib.mkOption {
        type = lib.types.str;
        description = "User whose login password wraps the key.";
      };
      helper = lib.mkOption {
        type = lib.types.str;
        readOnly = true;
        default = "${pkgs.secret}/bin/secret-unlock";
      };
      sealedKeyFile = lib.mkOption {
        type = lib.types.str;
        default = "/var/lib/sops-nix/key.sealed";
      };
      pamServices = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ "login" ];
        description = "Login services whose password unlocks the key. greetd and GDM run login's stacks, which an assertion checks, so they are covered. Screen lockers, sudo and SSH stay out.";
      };
    };
    appEnv.owner = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "jesse";
      description = ''
        User who gets the app env variables, the secrets named `<app>-<profile>-<var>` under an app
        profile `secret import` registered, decrypted to `/run/secrets/app-env/<app>/<profile>/<VAR>`
        with mode 0400 for `secret env` and `secret run`. Null deploys none.
      '';
    };
    agents.owner = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "jesse";
      description = ''
        User the agent sandboxes run as. The secrets `secret allow-agents` opts in are decrypted to
        `${agentsDir}/<name>` with mode 0400 for this user, on a ramfs that every agent sandbox
        mounts read-only; every other secret stays out. Null mirrors none.
      '';
    };
    host = lib.mkOption {
      type = lib.types.attrsOf hostSecretType;
      default = { };
      description = "Secrets for host users and services, decrypted to /run/secrets/<name>.";
    };
    catalog = lib.mkOption {
      type = lib.types.attrsOf (lib.types.attrsOf lib.types.anything);
      internal = true;
      default = { };
      description = "Each declared secret's kind and non-secret settings, for the secret CLI.";
    };
    startUnits = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      internal = true;
      default = [ ];
      description = "Units to start after a deployment, since a missing secret may have kept them stopped.";
    };
  };

  config = lib.mkMerge [
    {
      assertions = [
        {
          # A template can copy any secret's value to a file with another owner,
          # and withdrawal doesn't track rendered files.
          assertion = config.sops.templates == { };
          message = "sops.templates aren't supported with the secret store: they can copy a secret to another owner";
        }
        {
          assertion = badNames == [ ];
          message = "secret names may use only letters, digits, - and _: ${lib.concatStringsSep ", " badNames}";
        }
        {
          assertion = noncanonical == [ ];
          message = "secrets in ${cfg.file} must keep their declared name and /run/secrets/<name> path; overridden: ${lib.concatStringsSep ", " noncanonical}";
        }
        {
          assertion = !(storeSecrets ? app-env);
          message = "secrets: app-env is reserved for the app env registry";
        }
        {
          assertion = !(storeSecrets ? agent-access);
          message = "secrets: agent-access is reserved for the list of secrets agents may read";
        }
        {
          assertion = cfg.agents.owner != "root" && cfg.agents.owner != "agent-broker";
          message = "secrets.agents.owner must be the user the agent sandboxes run as";
        }
        {
          assertion = cfg.appEnv.owner != "agent-broker";
          message = "secrets.appEnv.owner can't be agent-broker";
        }
        {
          assertion = lib.allUnique keys;
          message = "secrets: each key in ${cfg.file} has exactly one consumer kind, but these share keys: ${lib.concatStringsSep ", " (lib.attrNames storeSecrets)}";
        }
      ];

      secrets.catalog = lib.mapAttrs (_: s: {
        kind = "host";
        inherit (s)
          key
          path
          owner
          group
          mode
          ;
      }) cfg.host;

      secrets.startUnits = lib.concatMap (s: s.restartUnits) (lib.attrValues cfg.host);

      systemd.services = lib.mapAttrs (_: paths: {
        wants = [ "sops-install-secrets.service" ];
        after = [ "sops-install-secrets.service" ];
        unitConfig.ConditionPathExists = paths;
      }) hostConsumers;

      environment.systemPackages = [ pkgs.secret ];
      environment.etc."secrets/config.json".text = builtins.toJSON {
        inherit (cfg) file keyFile;
        vaultEnabled = config.agentBroker.vault.enable or false;
        unlock = {
          inherit (cfg.unlock) enable sealedKeyFile helper;
          user = if cfg.unlock.enable then cfg.unlock.user else null;
          systemdCreds = "${config.systemd.package}/bin/systemd-creds";
          systemctl = "${config.systemd.package}/bin/systemctl";
          systemdRun = "${config.systemd.package}/bin/systemd-run";
          libcrypt = "${pkgs.libxcrypt}/lib/libcrypt.so.2";
        };
        secrets = cfg.catalog;
        units = lib.unique cfg.startUnits;
        agents =
          if cfg.agents.owner == null then
            null
          else
            {
              dir = agentsDir;
              inherit (cfg.agents) owner;
            };
      };

      systemd.tmpfiles.rules = [
        "d ${dirOf cfg.file} 0700 root root -"
        "d ${dirOf cfg.keyFile} 0700 root root -"
      ];

      sops = {
        age.keyFile = cfg.keyFile;
        age.sshKeyPaths = [ ];
        gnupg.sshKeyPaths = [ ];
        # The encrypted file lives on the host, outside the flake and the store.
        validateSopsFiles = false;
        useSystemdActivation = true;
        secrets = lib.mapAttrs (_: s: {
          sopsFile = cfg.file;
          format = "yaml";
          inherit (s)
            key
            owner
            group
            mode
            restartUnits
            ;
        }) cfg.host;
      };
    }

    (lib.mkIf (storeSecrets != { }) {
      systemd.services.sops-install-secrets = {
        path = [ config.systemd.package ];
        serviceConfig = {
          ExecCondition = lib.getExe storeReady;
          ExecStart = lib.mkForce [ (lib.getExe install) ];
        };
        # secret apply restarts it on demand.
        unitConfig.StartLimitIntervalSec = 0;
      };
    })

    (lib.mkIf (cfg.agents.owner != null) {
      # ramfs never swaps. Sandboxes bind the directory itself, so it stays in place, empty while
      # no secret is opted in or the store is locked.
      systemd.mounts = [
        {
          what = "ramfs";
          where = agentsDir;
          type = "ramfs";
          options = "mode=0500";
          wantedBy = [ "local-fs.target" ];
        }
      ];
      # ramfs takes no uid option, and tmpfiles may run before the mount on a switch.
      systemd.services.secrets-agents-dir = {
        description = "Hand the agent secret mirror to the sandbox user";
        wantedBy = [ "multi-user.target" ];
        unitConfig.RequiresMountsFor = agentsDir;
        serviceConfig = {
          Type = "oneshot";
          RemainAfterExit = true;
          ExecStart = [
            "${pkgs.coreutils}/bin/chown ${cfg.agents.owner}:root ${agentsDir}"
            "${pkgs.coreutils}/bin/chmod 0500 ${agentsDir}"
          ];
        };
      };
    })

    (lib.mkIf cfg.unlock.enable {
      assertions = [
        {
          assertion = lib.hasPrefix "/run/" cfg.keyFile;
          message = "secrets.unlock keeps the unwrapped key in memory, so secrets.keyFile must be under /run";
        }
      ]
      ++ lib.concatMap (
        service:
        let
          stack = loginStack service;
          loginHooked = lib.elem "login" cfg.unlock.pamServices;
          listed = lib.elem service cfg.unlock.pamServices;
          text = stack.textAuth && stack.textSession;
          coveredByLogin = loginHooked && stack.rules && text && stack.noEarlyExit;
          skips = "so a login there would skip unlocking";
        in
        [
          {
            assertion = listed || coveredByLogin;
            message =
              if !loginHooked || !stack.rules then
                "secrets.unlock: the ${service} PAM service no longer runs login's auth and session stacks, ${skips}; add it to secrets.unlock.pamServices"
              else if !text then
                "secrets.unlock: security.pam.services.${service}.text overrides the rules and no longer runs login's auth and session stacks, ${skips}; remove the text override"
              else
                "secrets.unlock: an auth rule in ${service} that can end or skip the stack runs before login's substack, ${skips}; remove it or order it after the login substack";
          }
          {
            assertion = !(listed && loginHooked && (stack.textAuth || stack.textSession));
            message = "secrets.unlock: ${service} still runs login's stack, which is already hooked, so listing it too would unlock twice; remove it from secrets.unlock.pamServices";
          }
        ]
      ) displayManagerPam;

      # ramfs never swaps, unlike tmpfs.
      systemd.mounts = [
        {
          what = "ramfs";
          where = dirOf cfg.keyFile;
          type = "ramfs";
          options = "mode=0700";
          wantedBy = [ "local-fs.target" ];
        }
      ];
      systemd.tmpfiles.rules = [ "d ${dirOf cfg.unlock.sealedKeyFile} 0700 root root -" ];

      systemd.services.secrets-apply = {
        description = "Deploy secrets after the host key is unlocked";
        serviceConfig = {
          Type = "oneshot";
          ExecStart = "${lib.getExe pkgs.secret} apply";
        };
      };

      security.pam.services = lib.mkMerge (
        map (service: {
          ${service}.rules = {
            # Stages the unwrapped key: before pam_unix (or the login substack), which ends the stack on success.
            auth.secrets-unlock = {
              order = anchorOrder service "auth" - 10;
              control = "optional";
              modulePath = pamExec;
              args = [
                "expose_authtok"
                "quiet"
                "seteuid"
                helper
                "pam"
              ];
            };
            # The session stack only runs for a login that passed authentication and the account checks.
            session.secrets-unlock = {
              order = anchorOrder service "session" + 10;
              control = "optional";
              modulePath = pamExec;
              args = [
                "quiet"
                "seteuid"
                "type=open_session"
                helper
                "pam"
              ];
            };
          };
        }) cfg.unlock.pamServices
        ++
          map
            (service: {
              ${service}.rules.password = {
                # pam_unix is the stack's only module, so required means the same as sufficient,
                # except that the rewrap still runs after it; it checks the shadow file itself.
                unix.control = lib.mkForce "required";
                secrets-rewrap = {
                  order = config.security.pam.services.${service}.rules.password.unix.order + 10;
                  control = "optional";
                  modulePath = pamExec;
                  args = [
                    "expose_authtok"
                    "quiet"
                    "seteuid"
                    helper
                    "pam"
                  ];
                };
              };
            })
            [
              "passwd"
              "chpasswd"
            ]
      );
    })
  ];
}
