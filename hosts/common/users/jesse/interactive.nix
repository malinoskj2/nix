{
  config,
  inputs,
  pkgs,
  ...
}:
{
  imports = [
    inputs.home-manager.nixosModules.home-manager

    ../../home-manager.nix
  ];

  users.users.jesse.extraGroups = [
    "audio"
    "systemd-journal"
    "video"
  ];

  # Home Manager's zsh runs compinit itself.
  programs.zsh.enableGlobalCompInit = false;

  # Covers account homes outside ~/.claude and ~/.codex, and `codex exec --ignore-user-config`.
  environment.etc = {
    "claude-code/managed-settings.json".text = builtins.toJSON {
      env = import ../../../../pkgs/sandbox/agent-sandbox/claude-telemetry-off.nix;
    };
    "codex/config.toml".source = (pkgs.formats.toml { }).generate "codex-config.toml" (
      import ../../../../pkgs/sandbox/agent-sandbox/codex-telemetry-off.nix
    );
  };

  home-manager.users.jesse = ../../../../users/jesse/profiles/${config.networking.hostName}.nix;
}
