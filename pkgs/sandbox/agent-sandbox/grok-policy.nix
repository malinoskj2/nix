# Grok counts requirements only from the root-owned /etc/grok, and nothing it or a project writes
# can change them. `managed` holds defaults that ~/.grok/config.toml may change.
{
  requirements = {
    # A key in the environment would be billed apart from the plan.
    auth.disable_api_key_auth = true;
    cli = {
      auto_update = false;
      # A shared leader listens in ~/.grok, which every sandbox shares, so one container's session
      # could run its commands in another. Grok can turn sharing on remotely where nothing pins it.
      use_leader = false;
    };
    permission.deny = import ../../../users/jesse/claude/denied-tools.nix;

    diagnostics.error_reporting = false;
    experiments.enabled = false;
    features = {
      campaigns = false;
      cloud_agents = false;
      cursor_relay_login = false;
      daemon_feedback_drafts = false;
      feedback = false;
      feedback_trace_card = false;
      managed_config = false;
      send_feedback_tool = false;
      shared_daemon = false;
      telemetry = false;
      writeback = false;
    };
    harness.disable_workspace_teleport = true;
    managed_mcps.enabled = false;
    relay.enabled = false;
    telemetry = {
      otel_enabled = false;
      trace_upload = false;
    };

    # Grok gets its own copies of the shared skills, rules and MCP servers, and Orca's hooks for
    # Claude and Codex would report a Grok session as theirs.
    compat = {
      claude = {
        agents = false;
        hooks = false;
        mcps = false;
        rules = false;
        sessions = false;
        skills = false;
      };
      codex = {
        hooks = false;
        sessions = false;
        skills = false;
      };
      cursor = {
        agents = false;
        hooks = false;
        mcps = false;
        rules = false;
        sessions = false;
        skills = false;
      };
    };
  };

  managed.ui.permission_mode = "always-approve";
}
