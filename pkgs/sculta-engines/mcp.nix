{
  lib,
  mcp-lazy,
  sculta-engines,
}:
let
  inherit (sculta-engines) engines goalPlanner;
  servers = {
    sculta.command = lib.getExe' engines.sculta "sculta-mcp";
    hullyeah.command = lib.getExe' engines.hullyeah "hullyeah-mcp";
    bonedry = {
      command = lib.getExe engines.bonedry;
      args = [ "mcp" ];
    };
    jolteon.command = lib.getExe' engines.jolteon "jolteon-mcp";
    rootcause = {
      command = lib.getExe engines.rootcause;
      args = [ "mcp" ];
    };
    goal-planner.command = lib.getExe goalPlanner;
  };
in
{
  mcpServers = lib.mapAttrs (name: server: {
    command = lib.getExe (mcp-lazy.wrap (server // { name = "${name}-mcp"; }));
    # Codex's config.toml merges these settings, so an empty list replaces arguments saved there.
    args = [ ];
    # CPU path tracing, world generation and multi-engine plans outlast Codex's 60-second default.
    toolTimeout = 600;
    programs = [
      "claude"
      "codex"
      "opencode"
    ];
  }) servers;
}
