{
  lib,
  mcp-lazy,
  web-mcp,
}:
let
  command = lib.getExe (
    mcp-lazy.wrap {
      name = "web-mcp";
      command = lib.getExe web-mcp;
    }
  );
in
{
  # A first call starts SearXNG and Firecrawl Local, and a scrape may render the page in Chromium.
  opencode.web = {
    type = "local";
    command = [ command ];
    timeout = {
      startup = 30000;
      execution = 240000;
    };
  };
}
