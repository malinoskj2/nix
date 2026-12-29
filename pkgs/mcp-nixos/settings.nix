{
  lib,
  mcp-lazy,
  mcp-nixos,
  writeShellScript,
}:
let
  # Its flake-inputs action has Nix copy the inputs of any flake it is pointed at to the store,
  # which every sandbox can read. A `path:` input can name a private file. Nothing else in the
  # server runs a program.
  server = writeShellScript "mcp-nixos-without-nix" ''
    PATH=/var/empty exec ${lib.getExe mcp-nixos} "$@"
  '';
  command = lib.getExe (
    mcp-lazy.wrap {
      name = "nixos-mcp";
      command = toString server;
      # FastMCP otherwise asks PyPI for a newer release each time the server starts.
      env.FASTMCP_CHECK_FOR_UPDATES = "off";
    }
  );
in
{
  stdio.nixos = { inherit command; };
  codex.nixos = {
    inherit command;
    env_vars = [
      "HTTP_PROXY"
      "HTTPS_PROXY"
      "NO_PROXY"
      "SSL_CERT_FILE"
      "NIX_SSL_CERT_FILE"
      "REQUESTS_CA_BUNDLE"
    ];
  };
  opencode.nixos = {
    type = "local";
    command = [ command ];
  };
}
