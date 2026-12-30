{
  config,
  lib,
  osConfig,
  pkgs,
  ...
}:
let
  shared = import ./agent-shared.nix {
    inherit lib;
    isHome = (osConfig.networking.hostName or null) == "home";
    extraRules = config.agentInstructions.extraRules or { };
  };
  veniceKey = osConfig.secrets.host.venice-api-key.path;
  veniceE2ee = import ../../pkgs/venice-e2ee/settings.nix;
  web = pkgs.callPackage ../../pkgs/web-mcp/settings.nix { };
  model = name: context: output: {
    name = "Venice · ${name}";
    limit = { inherit context output; };
  };
in
{
  # Orca's opencode2 agent and its OpenCode 2 session rows run this name.
  home.packages = [
    (pkgs.runCommand "opencode2" { } ''
      mkdir -p $out/bin
      ln -s ${lib.getExe config.programs.opencode.package} $out/bin/opencode2
    '')
  ];

  systemd.user.sockets.venice-e2ee = {
    Unit.Description = "Venice end-to-end encryption proxy (${veniceE2ee.address})";
    Socket.ListenStream = veniceE2ee.address;
    Install.WantedBy = [ "sockets.target" ];
  };

  # Exits after half an hour without requests; the socket starts it again.
  systemd.user.services.venice-e2ee = {
    Unit = {
      Description = "Venice end-to-end encryption proxy";
      Requires = [ "venice-e2ee.socket" ];
      After = [ "venice-e2ee.socket" ];
    };
    Service = {
      ExecStart = lib.getExe pkgs.venice-e2ee;
      NoNewPrivileges = true;
      MemoryMax = "1G";
      TasksMax = 64;
      UMask = "0077";
    };
  };

  programs.opencode = {
    enable = true;
    package = pkgs.qwen-prompt.opencode;
    inherit (shared) context;
    skills = shared.skillSet;

    # The package starts llama-swap per session and adds the local provider; qwen-opencode's own config hides Venice.
    settings = {
      update = "disable";
      # Code Mode can control other sessions independently of shell permissions.
      permissions = [
        {
          action = "opencode_api";
          resource = "*";
          effect = "deny";
        }
      ];
      mcp.servers = web.opencode;
      providers.venice-e2ee = veniceE2ee.opencode "{file:${veniceKey}}";
      providers.venice = {
        # A missing file reads as an empty key: OpenCode still starts, and Venice requests fail as unauthenticated.
        settings.apiKey = "{file:${veniceKey}}";
        models = {
          deepseek-v4-1-flash-uncensored = model "DeepSeek V4.1 Flash Uncensored" 1000000 131072;
          deepseek-v4-1-flash-1017-uncensored = model "DeepSeek V4.1 Flash 1017 Uncensored" 1000000 131072;
          deepseek-v4-1-flash = model "DeepSeek V4.1 Flash" 1000000 262144;
          deepseek-v4-1-flash-1214 = model "DeepSeek V4.1 Flash 1214" 1000000 262144 // {
            capabilities = {
              input = [
                "text"
                "image"
              ];
              output = [ "text" ];
              tools = true;
              reasoning = {
                supported = true;
                effort = [
                  "none"
                  "low"
                  "high"
                  "max"
                ];
              };
            };
            settings.reasoningEffort = "high";
            cost = {
              input = 0.15;
              cache.read = 0.0075;
              output = 0.60;
            };
          };
          deepseek-v4-pro = model "DeepSeek V4 Pro" 1000000 262144;
          deepseek-v4-pro-0813 = model "DeepSeek V4 Pro 0813" 1000000 262144;
          glm-5-3-flash-uncensored = model "GLM 5.3 Flash Uncensored" 1048576 131072;
          qwen-3-6-plus = model "Qwen 3.6 Plus Uncensored" 1000000 65536;
          venice-uncensored-1-2 = model "Venice Uncensored 1.2" 128000 8192;
          kimi-k3 = model "Kimi K3" 1000000 131072;
        };
      };
    };
  };
}
