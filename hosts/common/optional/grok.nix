{
  config,
  lib,
  pkgs,
  ...
}:
let
  toml = pkgs.formats.toml { };
  policy = import ../../../pkgs/sandbox/agent-sandbox/grok-policy.nix;
  mcpClients = import ../../../pkgs/mcp/agent-mcp-clients.nix { inherit lib; };
in
{
  environment.etc = {
    "grok/requirements.toml".source = toml.generate "grok-requirements.toml" policy.requirements;
    "grok/managed_config.toml".source = toml.generate "grok-managed-config.toml" (
      policy.managed
      // {
        mcp_servers = mcpClients.grok config.home-manager.users.jesse.agentTools.mcpServers;
      }
    );
  };
}
