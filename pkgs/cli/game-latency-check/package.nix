{
  blood-kit,
  coreutils,
  drm_info,
  hyprland,
  procps,
  systemd,
  util-linux,
  xrandr,
}:
blood-kit.buildTool {
  pname = "game-latency-check";
  directory = ./.;
  description = "Read-only Hyprland and Linux latency diagnostics for running games";
  runtimeInputs = [
    coreutils
    drm_info
    hyprland
    procps
    systemd
    util-linux
    xrandr
  ];
}
