{
  coreutils,
  glib,
  hyprland,
  jq,
  socat,
  systemd,
  wallpaper-randomize,
  writeShellApplication,
}:

# tohru-wallpaper comes from the session's Tohru package on PATH.
writeShellApplication {
  name = "wallpaper-autopause";
  runtimeInputs = [
    coreutils
    glib
    hyprland
    jq
    socat
    systemd
    wallpaper-randomize
  ];
  text = builtins.readFile ./wallpaper-autopause.sh;
  meta = {
    description = "Pause video wallpapers on occupied workspaces and the lock screen";
    inherit (wallpaper-randomize.meta) platforms;
  };
}
