{
  lib,
  mcp-lazy,
  web-mcp,
}:
{
  # A first call starts SearXNG and Firecrawl Local, and a scrape may render the page in Chromium.
  mcpServers.web = {
    command = lib.getExe (
      mcp-lazy.wrap {
        name = "web-mcp";
        command = lib.getExe web-mcp;
      }
    );
    startupTimeout = 30;
    toolTimeout = 240;
    programs = [ "opencode" ];
  };
}
