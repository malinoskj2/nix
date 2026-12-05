{
  config,
  inputs,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.programs.tohru;
  profile = config.programs.firefox.profiles.default.path;
  packages = inputs.tohru.packages.${pkgs.stdenv.hostPlatform.system};
  xpi = "${packages.tohru-youtube-extension}/share/tohru/youtube-context.xpi";
in
lib.mkIf cfg.enable {
  programs.firefox.localAutoConfig = [
    (pkgs.replaceVars ./autoconfig.js {
      profile = builtins.toJSON profile;
      xpi = builtins.toJSON xpi;
    })
  ];

  home.file.".mozilla/native-messaging-hosts/com.tohru.youtube_context.json".text = builtins.toJSON {
    name = "com.tohru.youtube_context";
    description = "Tohru's local YouTube playback and captions host";
    path = lib.getExe packages.tohru-youtube-native;
    type = "stdio";
    allowed_extensions = [ "youtube-context@tohru.local" ];
  };
}
