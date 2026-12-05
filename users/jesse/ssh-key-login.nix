{
  lib,
  osConfig,
  pkgs,
  ...
}:
let
  prefix = "ssh-passphrase-";
  passphrases = lib.filterAttrs (name: _: lib.hasPrefix prefix name) osConfig.secrets.host;
  askpass = pkgs.writeShellScript "ssh-key-login-askpass" ''
    case "$1" in
      'Enter passphrase for '*) exec ${lib.getExe' pkgs.coreutils "cat"} -- "$SSH_KEY_LOGIN_PASSPHRASE_FILE" ;;
      *) exit 1 ;;
    esac
  '';
  loadKeys = pkgs.writeShellApplication {
    name = "load-login-ssh-keys";
    runtimeInputs = [
      osConfig.programs.ssh.package
      pkgs.coreutils
      pkgs.gawk
      pkgs.gnugrep
    ];
    text = ''
      export SSH_ASKPASS=${askpass} SSH_ASKPASS_REQUIRE=never
      export LC_ALL=C
      shopt -s nullglob dotglob
      target=''${1-}
      failed=0

      for key in "$HOME"/.ssh/*; do
        [[ -f $key ]] || continue
        if ! head -c 64 -- "$key" | grep -aE '^-----BEGIN ((OPENSSH|RSA|DSA|EC|ENCRYPTED) )?PRIVATE KEY-----$' >/dev/null; then
          continue
        fi
        if [[ -n $target ]]; then
          name=''${key##*/}
          if [[ ! $name =~ ^[A-Za-z0-9_-]+$ || $name == sha256-* ]]; then
            digest=$(printf '%s' "$name" | sha256sum)
            name=sha256-''${digest%% *}
          fi
          [[ $name == "$target" ]] || continue
        fi
        if fingerprint=$(ssh-keygen -l -E sha256 -f "$key" 2>/dev/null | awk 'NR == 1 { print $2 }') \
          && ssh-add -l -E sha256 | awk -v fingerprint="$fingerprint" '$2 == fingerprint { found = 1 } END { exit !found }'; then
          continue
        fi

        if [[ -n $target ]]; then
          export SSH_KEY_LOGIN_PASSPHRASE_FILE="/run/secrets/${prefix}$target"
          [[ -r $SSH_KEY_LOGIN_PASSPHRASE_FILE ]] || exit 1
          SSH_ASKPASS_REQUIRE=force exec ssh-add -q -t 52w -- "$key" </dev/null
        fi
        if ssh-keygen -y -P "" -f "$key" >/dev/null 2>&1; then
          ssh-add -q -t 52w -- "$key" </dev/null || failed=1
        fi
      done
      exit "$failed"
    '';
  };
  agent = {
    Requires = [ "ssh-agent.service" ];
    After = [ "ssh-agent.service" ];
  };
  socket = "SSH_AUTH_SOCK=%t/ssh-agent";
in
{
  systemd.user.paths = lib.mapAttrs' (
    name: secret:
    lib.nameValuePair "ssh-key-login@${lib.removePrefix prefix name}" {
      Unit.Description = "Watch for ${name}";
      Path.PathExists = secret.path;
      Install.WantedBy = [ "default.target" ];
    }
  ) passphrases;

  systemd.user.services.ssh-key-login = {
    Unit = agent // {
      Description = "Load SSH keys without passphrases into the session agent";
    };
    Service = {
      Type = "oneshot";
      Environment = socket;
      ExecStart = lib.getExe loadKeys;
      TimeoutStartSec = 10;
    };
    Install.WantedBy = [ "default.target" ];
  };

  systemd.user.services."ssh-key-login@" = {
    Unit = agent // {
      Description = "Load SSH key %i into the session agent";
      # A persistent PathExists would immediately retry a failed start.
      StartLimitIntervalSec = 30;
      StartLimitBurst = 1;
    };
    Service = {
      Type = "oneshot";
      Environment = socket;
      ExecStart = "${lib.getExe loadKeys} %i";
      RemainAfterExit = true;
      TimeoutStartSec = 10;
    };
  };
}
