{ lib }:
let
  programs = [
    "antigravity"
    "claude"
    "codex"
    "grok"
    "opencode"
  ];
  render =
    program: convert: servers:
    lib.mapAttrs (_: server: convert server // (server.overrides.${program} or { })) (
      lib.filterAttrs (_: server: lib.elem program (server.programs or programs)) servers
    );
  # Codex and Antigravity merge these settings into their own files, where an empty list of
  # arguments replaces saved ones, so a missing and an empty list differ.
  stdio =
    server:
    {
      inherit (server) command;
    }
    // lib.optionalAttrs (server.args or null != null) { inherit (server) args; };
  isRemote = server: server.url or null != null;
  startup = server: server.startupTimeout or null;
  tool = server: server.toolTimeout or null;
in
{
  inherit programs;

  antigravity = render "antigravity" (
    server:
    if isRemote server then
      {
        serverUrl = server.url;
      }
      // lib.optionalAttrs (tool server != null) { timeoutSeconds = tool server; }
    else
      stdio server
  );

  claude = render "claude" (
    server:
    if isRemote server then
      {
        type = "http";
        inherit (server) url;
      }
    else
      stdio server
  );

  codex = render "codex" (
    server:
    (if isRemote server then { inherit (server) url; } else stdio server)
    // lib.optionalAttrs (startup server != null) { startup_timeout_sec = startup server; }
    // lib.optionalAttrs (tool server != null) { tool_timeout_sec = tool server; }
    # Codex starts servers with a filtered environment.
    // lib.optionalAttrs (server.envVars or [ ] != [ ]) { env_vars = server.envVars; }
  );

  grok = render "grok" (
    server:
    (if isRemote server then { inherit (server) url; } else stdio server)
    // lib.optionalAttrs (startup server != null) { startup_timeout_sec = startup server; }
    // lib.optionalAttrs (tool server != null) { tool_timeout_sec = tool server; }
  );

  opencode = render "opencode" (
    server:
    let
      timeout =
        lib.optionalAttrs (startup server != null) { startup = startup server * 1000; }
        // lib.optionalAttrs (tool server != null) { execution = tool server * 1000; };
      args = if server.args or null == null then [ ] else server.args;
    in
    (
      if isRemote server then
        {
          type = "remote";
          inherit (server) url;
          oauth = false;
        }
      else
        {
          type = "local";
          command = [ server.command ] ++ args;
        }
    )
    // lib.optionalAttrs (timeout != { }) { inherit timeout; }
  );
}
