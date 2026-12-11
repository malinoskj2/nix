{ pkgs, ... }:
let
  extension = pkgs.discord-sentiment-shield;
in
{
  # Release Firefox only installs signed extensions, and this one is unsigned. AutoConfig
  # registers it as a built-in add-on, which Firefox loads from a resource: URL without a
  # signature, the way it ships its own; signing stays required for every other add-on.
  programs.firefox.localAutoConfig = [
    (pkgs.replaceVars ./autoconfig.js {
      inherit (extension) version;
      inherit (extension.passthru) addonId;
      extensionDir = "${extension}/${extension.passthru.extensionDir}";
    })
  ];
}
