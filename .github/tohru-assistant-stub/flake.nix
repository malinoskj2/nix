{
  description = "Options of the private tohru-assistant module that this repository sets, for checks without access to it";

  outputs = _: {
    homeManagerModules.default =
      { lib, ... }:
      {
        options.programs.tohru-assistant.enable = lib.mkEnableOption "the assistant app, which this stub doesn't have";
      };
  };
}
