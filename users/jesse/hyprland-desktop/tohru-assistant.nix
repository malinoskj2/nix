{ config, inputs, ... }:
{
  # A separate module, so hosts without the voice service never fetch the app's source.
  imports = [ inputs.tohru-assistant.homeManagerModules.default ];

  programs.tohru-assistant.enable = config.programs.tohru.assistant.voice.enable;
}
