{
  config,
  lib,
  pkgs,
  ...
}:
let
  playwrightMcp = lib.getExe (
    pkgs.mcp-lazy.wrap {
      name = "playwright-mcp";
      command = lib.getExe pkgs.playwright-mcp;
      args = [
        "--headless"
        "--output-dir"
        "${config.xdg.cacheHome}/playwright-mcp"
      ];
    }
  );
  # Secret-free sign-ins (SSO, magic links, human takeover) run in headed real
  # Chrome through Patchright, not the headless Playwright Chromium below.
  # Accounts with a bot-held password or TOTP go through agent-vault.
  signupMcp = lib.getExe (
    pkgs.mcp-lazy.wrap {
      name = "signup-mcp";
      command = lib.getExe pkgs.signup-browser;
    }
  );
in
{
  imports = [ ../dev-bin.nix ];

  home.packages = with pkgs; [
    betterleaks-push-gate.gh
    council
    gnumake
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

  agentTools.mcpServers =
    lib.mapAttrs
      (_: command: {
        inherit command;
        programs = [
          "claude"
          "opencode"
        ];
      })
      {
        playwright = playwrightMcp;
        signup = signupMcp;
      };
}
