{
  config,
  lib,
  pkgs,
  ...
}:
let
  inherit (lib) mkOption types;
  cfg = config.agentInstructions;
  clients = import ../../pkgs/mcp/agent-mcp-clients.nix { inherit lib; };
  json = (pkgs.formats.json { }).type;
  optional =
    type: description:
    mkOption {
      type = types.nullOr type;
      default = null;
      inherit description;
    };
in
{
  options = {
    agentInstructions = {
      extraRules = mkOption {
        type = types.attrsOf types.path;
        default = { };
        description = "Additional shared Markdown rule files included across every Nix-managed agent harness.";
      };
      personal = mkOption {
        type = types.bool;
        default = false;
        description = "Whether agents get the rules and skills for jesse's own machine: his bots, games, local models and host switching.";
      };
    };

    agentTools = {
      skills = mkOption {
        type = types.attrsOf types.path;
        default = { };
        description = "Skill directories given to every Nix-managed agent harness, next to the shared ones.";
      };
      mcpServers = mkOption {
        default = { };
        description = "MCP servers, each defined once and written in the format of every harness in its `programs`.";
        type = types.attrsOf (
          types.submodule {
            options = {
              command = optional types.str "Program of a stdio server.";
              args = optional (types.listOf types.str) "Arguments of a stdio server.";
              url = optional types.str "Address of an HTTP server.";
              startupTimeout = optional types.ints.positive "Seconds the server may take to start.";
              toolTimeout = optional types.ints.positive "Seconds one tool call may take.";
              envVars = mkOption {
                type = types.listOf types.str;
                default = [ ];
                description = "Variables Codex passes on to the server.";
              };
              programs = mkOption {
                type = types.listOf (types.enum clients.programs);
                default = clients.programs;
                description = "Harnesses that get the server.";
              };
              overrides = mkOption {
                type = types.attrsOf json;
                default = { };
                description = "Settings replaced for one harness, in its own format.";
              };
            };
          }
        );
      };
    };
  };

  config._module.args = {
    agentMcpClients = clients;
    agentShared = import ./agent-shared.nix {
      inherit lib;
      isHome = cfg.personal;
      inherit (cfg) extraRules;
    };
  };
}
