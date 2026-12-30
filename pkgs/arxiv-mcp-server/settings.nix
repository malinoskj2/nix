{
  arxiv-mcp-server,
  lib,
  mcp-lazy,
}:
{
  mcpServers.arxiv = {
    command = lib.getExe (
      mcp-lazy.wrap {
        name = "arxiv-mcp";
        command = lib.getExe arxiv-mcp-server;
      }
    );
    programs = [
      "claude"
      "codex"
      "opencode"
    ];
    envVars = [
      "XDG_DATA_HOME"
      "HTTP_PROXY"
      "HTTPS_PROXY"
      "NO_PROXY"
      "SSL_CERT_FILE"
      "REQUESTS_CA_BUNDLE"
    ];
  };
}
