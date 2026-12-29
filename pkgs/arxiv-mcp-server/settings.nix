{
  arxiv-mcp-server,
  lib,
  mcp-lazy,
}:
let
  command = lib.getExe (
    mcp-lazy.wrap {
      name = "arxiv-mcp";
      command = lib.getExe arxiv-mcp-server;
    }
  );
in
{
  stdio.arxiv = { inherit command; };
  codex.arxiv = {
    inherit command;
    env_vars = [
      "XDG_DATA_HOME"
      "HTTP_PROXY"
      "HTTPS_PROXY"
      "NO_PROXY"
      "SSL_CERT_FILE"
      "REQUESTS_CA_BUNDLE"
    ];
  };
  opencode.arxiv = {
    type = "local";
    command = [ command ];
  };
}
