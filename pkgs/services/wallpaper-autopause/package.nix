{
  blood-kit,
  coreutils,
  glib,
  hyprland,
  systemd,
  wallpaper-randomize,
}:
# tohru-wallpaper comes from the session's Tohru package on PATH.
blood-kit.buildTool {
  pname = "wallpaper-autopause";
  directory = ./.;
  description = "Pause video wallpapers on occupied workspaces and the lock screen";
  runtimeInputs = [
    coreutils
    glib
    hyprland
    systemd
    wallpaper-randomize
  ];
}
