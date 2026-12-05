{
  config,
  lib,
  pkgs,
  ...
}:
let
  playwrightArgs = [
    "--headless"
    "--output-dir"
    "${config.xdg.cacheHome}/playwright-mcp"
  ];
  signupArgs = [
    "--config"
    (toString (
      pkgs.writeText "signup-browser.json" (builtins.toJSON { browser.launchOptions.headless = false; })
    ))
    "--sandbox"
    "--executable-path"
    (lib.getExe pkgs.google-chrome)
    "--user-data-dir"
    "${config.xdg.dataHome}/signup-browser/profile"
    "--output-dir"
    "${config.xdg.cacheHome}/signup-browser"
  ];
in
{
  imports = [ ../dev-bin.nix ];

  home.packages = with pkgs; [
    betterleaks-push-gate.gh
    council
    gnumake
    nil
    nixfmt
    nodejs
    pkg-config
    playwright-test
    python3
    ts-lints
  ];

  home.sessionVariables = {
    PLAYWRIGHT_BROWSERS_PATH = "${pkgs.playwright-browsers}";
    PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS = "true";
  };

  programs.claude-code.mcpServers.playwright = {
    command = lib.getExe pkgs.playwright-mcp;
    args = playwrightArgs;
  };
  programs.claude-code.mcpServers.signup = {
    command = lib.getExe pkgs.patchright-mcp;
    args = signupArgs;
  };
  programs.opencode.settings.mcp.servers.signup = {
    type = "local";
    command = [ (lib.getExe pkgs.patchright-mcp) ] ++ signupArgs;
  };
  programs.opencode.settings.mcp.servers.playwright = {
    type = "local";
    command = [ (lib.getExe pkgs.playwright-mcp) ] ++ playwrightArgs;
  };
}
