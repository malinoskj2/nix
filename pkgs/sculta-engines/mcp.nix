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
  # Codex's config.toml merges these settings, so an empty list replaces arguments saved there.
  stdio = lib.mapAttrs (name: server: {
    command = lib.getExe (mcp-lazy.wrap (server // { name = "${name}-mcp"; }));
    args = [ ];
  }) servers;
  # CPU path tracing, world generation and multi-engine plans outlast Codex's 60-second default.
  timeoutSec = 600;
in
{
  claude = stdio;

  codex = lib.mapAttrs (_: server: server // { tool_timeout_sec = timeoutSec; }) stdio;

  opencode = lib.mapAttrs (_: server: {
    type = "local";
    command = [ server.command ];
    timeout.execution = timeoutSec * 1000;
  }) stdio;
}
