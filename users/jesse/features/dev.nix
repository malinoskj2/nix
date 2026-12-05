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
  # Secret-free sign-ins (SSO, magic links, human takeover) run in headed real
  # Chrome through Patchright, not the headless Playwright Chromium below.
  # Accounts with a bot-held password or TOTP go through agent-vault.
  signupMcp = pkgs.signup-browser;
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
    command = lib.getExe signupMcp;
  };
  programs.opencode.settings.mcp.servers.signup = {
    type = "local";
    command = [ (lib.getExe signupMcp) ];
  };
  programs.opencode.settings.mcp.servers.playwright = {
    type = "local";
    command = [ (lib.getExe pkgs.playwright-mcp) ] ++ playwrightArgs;
  };
}
