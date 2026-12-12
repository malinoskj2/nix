# Codex has no per-model settings: each entry applies only to sessions on that model.
{ lib }:
let
  settings = {
    "gpt-6.3-astra" = {
      model_context_window = 872000;
      model_auto_compact_token_limit = 400000;
    };
  };
  overrideArgs =
    modelSettings:
    lib.concatLists (
      lib.mapAttrsToList (name: value: [
        "-c"
        "${name}=${builtins.toJSON value}"
      ]) modelSettings
    );
in
{
  inherit settings;
  shellFunction = ''
    codex_model_overrides() {
      case $1 in
  ''
  + lib.concatStrings (
    lib.mapAttrsToList (
      model: modelSettings:
      "    ${lib.escapeShellArg model}) model_overrides=(${lib.escapeShellArgs (overrideArgs modelSettings)}) ;;\n"
    ) settings
  )
  + ''
        *) model_overrides=() ;;
      esac
    }
  '';
}
