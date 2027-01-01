{
  coreutils,
  jq,
  lib,
  util-linux,
  writeShellApplication,
}:

# tohru-wallpaper comes from the session's Tohru package on PATH.
writeShellApplication {
  name = "wallpaper-randomize";
  runtimeInputs = [
    coreutils
    jq
    util-linux
  ];
  text = builtins.readFile ./wallpaper-randomize.sh;
  meta = {
    description = "Assign monitors random video wallpapers through Tohru's wallpaper owner";
    platforms = lib.platforms.linux;
  };
}
