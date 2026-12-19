{ lib, ... }:
{
  options.agentInstructions.extraRules = lib.mkOption {
    type = lib.types.attrsOf lib.types.path;
    default = { };
    description = "Additional shared Markdown rule files included across every Nix-managed agent harness.";
  };
}
