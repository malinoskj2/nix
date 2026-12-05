{
  lib,
  osConfig,
  pkgs,
  ...
}:
let
  secret = osConfig.secrets.host.github2-passphrase.path;
  askpass = pkgs.writeShellScript "github2-askpass" ''
    case "$1" in
      'Enter passphrase for '*) exec ${lib.getExe' pkgs.coreutils "cat"} -- ${lib.escapeShellArg secret} ;;
      *) exit 1 ;;
    esac
  '';
  loadKey = pkgs.writeShellApplication {
    name = "load-github2-key";
    runtimeInputs = [
      osConfig.programs.ssh.package
      pkgs.gawk
    ];
    text = ''
      key="$HOME/.ssh/github2"
      test -r ${lib.escapeShellArg secret}
      fingerprint=$(ssh-keygen -l -E sha256 -f "$key" | awk '{ print $2 }')
      if ssh-add -l -E sha256 | awk -v fingerprint="$fingerprint" '$2 == fingerprint { found = 1 } END { exit !found }'; then
        exit 0
      fi
      SSH_ASKPASS=${askpass} SSH_ASKPASS_REQUIRE=force exec ssh-add "$key" </dev/null
    '';
  };
in
{
  systemd.user.paths.ssh-key-login = {
    Unit.Description = "Watch for the GitHub SSH key passphrase";
    Path.PathExists = secret;
    Install.WantedBy = [ "default.target" ];
  };

  systemd.user.services.ssh-key-login = {
    Unit = {
      Description = "Load the GitHub SSH key into the session agent";
      Requires = [ "ssh-agent.service" ];
      After = [ "ssh-agent.service" ];
      # PathExists keeps firing after a failed start while the file still exists.
      StartLimitIntervalSec = 30;
      StartLimitBurst = 1;
    };
    Service = {
      Type = "oneshot";
      RemainAfterExit = true;
      TimeoutStartSec = 10;
      Environment = "SSH_AUTH_SOCK=%t/ssh-agent";
      ExecStart = lib.getExe loadKey;
    };
  };
}
