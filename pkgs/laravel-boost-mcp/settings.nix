{ laravel-boost-mcp, lib }:
let
  command = lib.getExe laravel-boost-mcp;
in
{
  stdio.laravel-boost = { inherit command; };
  codex.laravel-boost = {
    inherit command;
    startup_timeout_sec = 30;
    # Boost lets a single tool, such as tinker, run for 180 seconds.
    tool_timeout_sec = 200;
    env_vars = [
      "HTTP_PROXY"
      "HTTPS_PROXY"
      "NO_PROXY"
      "SSL_CERT_FILE"
      "NIX_SSL_CERT_FILE"
    ];
  };
  opencode.laravel-boost = {
    type = "local";
    command = [ command ];
    timeout = {
      startup = 30000;
      execution = 200000;
    };
  };
}
