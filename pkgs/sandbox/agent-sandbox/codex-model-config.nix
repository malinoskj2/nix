# Codex has no per-model settings: each entry applies only to sessions on that model.
{ lib }:
let
  settings = {
    "gpt-6.3-astra" = {
      model_context_window = 872000;
      model_auto_compact_token_limit = 400000;
    };
  };
in
{
  inherit settings;
  # A launch whose overrides can't be worked out still starts, without them.
  wrapperText =
    { codex-model-overrides, writeText }:
    ''
      mapfile -d "" -t model_overrides < <(${lib.getExe codex-model-overrides} \
        --settings ${writeText "codex-model-settings.json" (builtins.toJSON settings)} -- "$@")
      set -- "''${model_overrides[@]}" "$@"
    '';
}
