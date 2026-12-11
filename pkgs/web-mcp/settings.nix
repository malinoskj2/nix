{ lib, web-mcp }:
{
  # A first call starts SearXNG and Firecrawl Local, and a scrape may render the page in Chromium.
  opencode.web = {
    type = "local";
    command = [ (lib.getExe web-mcp) ];
    timeout = {
      startup = 30000;
      execution = 240000;
    };
  };
}
