{ laravel-boost-mcp, lib }:
{
  mcpServers.laravel-boost = {
    command = lib.getExe laravel-boost-mcp;
    startupTimeout = 30;
    # Boost lets a single tool, such as tinker, run for 180 seconds.
    toolTimeout = 200;
    envVars = [
      "HTTP_PROXY"
      "HTTPS_PROXY"
      "NO_PROXY"
      "SSL_CERT_FILE"
      "NIX_SSL_CERT_FILE"
    ];
  };
}
