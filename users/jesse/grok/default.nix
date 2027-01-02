{
  agentShared,
  config,
  lib,
  pkgs,
  ...
}:
let
  sandbox = config.agentSandbox.package;
in
{
  # Grok's settings and MCP servers are in /etc/grok (hosts/common/optional/grok.nix), so its own
  # ~/.grok/config.toml stays Grok's to write.
  home.packages = [ pkgs.unstable.grok-build ];

  home.file = {
    ".grok/AGENTS.md".text = agentShared.baseContext;
    ".grok/skills" = {
      source = agentShared.skills;
      recursive = true;
    };
  }
  // lib.mapAttrs' (
    name: source: lib.nameValuePair ".grok/skills/${name}" { inherit source; }
  ) config.agentTools.skills
  // lib.mapAttrs' (
    name: text: lib.nameValuePair ".grok/rules/${name}.md" { inherit text; }
  ) agentShared.plainRules;

  systemd.user = {
    services.grok-login-renew = {
      Unit.Description = "Renew Grok's login before it expires";
      Service = {
        Type = "oneshot";
        ExecStart = lib.getExe' sandbox "grok-login-renew";
        TimeoutStartSec = "90s";
      };
    };
    timers.grok-login-renew = {
      Unit.Description = "Check Grok's login";
      Timer.OnCalendar = "*:0/5";
      Install.WantedBy = [ "timers.target" ];
    };
    paths.agent-sandbox-credentials.Path.PathChanged = [
      "${config.home.homeDirectory}/.grok/auth.json"
    ];
  };
}
