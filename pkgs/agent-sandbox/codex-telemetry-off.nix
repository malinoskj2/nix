{
  analytics.enabled = false;
  feedback.enabled = false;
  otel = {
    exporter = "none";
    metrics_exporter = "none";
    trace_exporter = "none";
  };
  # On by default since 0.180, it sends the install ID, OS and locale to OpenAI for rollout
  # flags. A -c override would stop every TUI at a prompt about its app-server daemon.
  features.statsig_gates = false;
}
