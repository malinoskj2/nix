{
  config,
  lib,
  pkgs,
  ...
}:
let
  files = config.programs.firefox.localAutoConfig;
in
{
  options.programs.firefox.localAutoConfig = lib.mkOption {
    type = lib.types.listOf lib.types.path;
    default = [ ];
    description = "Trusted local Firefox AutoConfig scripts, loaded at startup.";
  };

  config.programs.firefox.package = lib.mkIf (files != [ ]) (
    pkgs.firefox.override {
      extraPrefsFiles = files;
    }
  );
}
