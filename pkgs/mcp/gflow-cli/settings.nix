{
  gflow-cli,
  lib,
  mcp-lazy,
}:
let
  server =
    name: env:
    lib.getExe (
      mcp-lazy.wrap {
        inherit name env;
        command = lib.getExe gflow-cli;
        args = [
          "mcp"
          "run"
        ];
      }
    );
  # Antigravity and OpenCode have no tool search and send every definition with each request, so
  # they get the generation tools and what those need instead of all 48 tools and 80 KB.
  compact = server "gflow-compact-mcp" {
    GFLOW_MCP_TOOLS = lib.concatStringsSep " " [
      "gflow_auth_status"
      "gflow_download_media"
      "gflow_generate_image"
      "gflow_generate_video"
      "gflow_get_credits"
      "gflow_list_models"
      "gflow_list_projects"
      "gflow_reconcile_task"
      "gflow_show_media"
      "gflow_upload_image"
    ];
  };
  # A generation waits up to 10 minutes for Flow, after up to 3 for another session's browser.
  toolTimeout = 900;
in
{
  mcpServers.gflow = {
    command = server "gflow-mcp" { };
    inherit toolTimeout;
    startupTimeout = 30;
    # What Chrome needs to open a window, to read the cookies it saved at sign-in and, in an agent
    # sandbox, to go out through the egress proxy.
    envVars = [
      "DBUS_SESSION_BUS_ADDRESS"
      "DISPLAY"
      "HTTPS_PROXY"
      "HTTP_PROXY"
      "NO_PROXY"
      "WAYLAND_DISPLAY"
      "XAUTHORITY"
      "XDG_DATA_HOME"
      "XDG_RUNTIME_DIR"
    ];
    overrides = {
      antigravity = {
        command = compact;
        timeoutSeconds = toolTimeout;
      };
      opencode.command = [ compact ];
    };
  };
}
