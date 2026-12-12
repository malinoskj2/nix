{ lib, sculta-engines }:
let
  inherit (sculta-engines) engines goalPlanner;
  stdio = {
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
  # CPU path tracing, world generation and multi-engine plans outlast Codex's 60-second default.
  timeoutSec = 600;
in
{
  claude = stdio;

  codex = lib.mapAttrs (_: server: server // { tool_timeout_sec = timeoutSec; }) stdio;

  opencode = lib.mapAttrs (_: server: {
    type = "local";
    command = [ server.command ] ++ server.args or [ ];
    timeout.execution = timeoutSec * 1000;
  }) stdio;
}
