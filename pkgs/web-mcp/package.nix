{
  firecrawl-local,
  lib,
  nodejs_24,
  runCommand,
  searxng,
  util-linux,
  writeShellApplication,
}:
let
  sources = [
    ./client.ts
    ./json.ts
    ./mcp.ts
    ./paths.ts
    ./supervisor.ts
    ./tools.ts
  ];
  app = runCommand "web-mcp-app" { } ''
    mkdir -p "$out"
    ${lib.concatMapStrings (file: ''
      cp ${file} "$out/${baseNameOf file}"
    '') sources}
  '';
  environment = {
    WEB_MCP_FLOCK = lib.getExe' util-linux "flock";
    WEB_MCP_SETPRIV = lib.getExe' util-linux "setpriv";
    WEB_MCP_FIRECRAWL = lib.getExe firecrawl-local;
    WEB_MCP_SEARXNG = lib.getExe' searxng "searxng-run";
  };
  exports = lib.concatStrings (
    lib.mapAttrsToList (name: value: "export ${name}=${lib.escapeShellArg value}\n") environment
  );
  package = writeShellApplication {
    name = "web-mcp";
    # OpenCode's wrapper prefixes LD_LIBRARY_PATH with libraries from its own nixpkgs, whose glibc
    # is newer than the one Chromium, Node and SearXNG here load.
    text = ''
      unset LD_LIBRARY_PATH
      ${exports}
      exec ${lib.getExe nodejs_24} ${app}/mcp.ts "$@"
    '';
    meta.description = "MCP web search and page reader on an on-demand SearXNG and Firecrawl Local";
  };
  tests = runCommand "web-mcp-test" { } ''
    export HOME="$TMPDIR"
    export WEB_MCP_FLOCK=${environment.WEB_MCP_FLOCK}
    export WEB_MCP_SETPRIV=${environment.WEB_MCP_SETPRIV}
    cp -R ${app}/. .
    cp ${./web-mcp.test.ts} web-mcp.test.ts
    cp ${./fake-service.fixture.ts} fake-service.fixture.ts
    ${lib.getExe nodejs_24} --test web-mcp.test.ts
    touch "$out"
  '';
in
package.overrideAttrs (old: {
  passthru = (old.passthru or { }) // {
    inherit app;
    tests.lifecycle = tests;
  };
})
