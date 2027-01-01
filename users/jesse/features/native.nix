{ lib, pkgs, ... }:
{
  home.packages =
    with pkgs;
    [
      clang
      (lib.setPrio ((clang.meta.priority or lib.meta.defaultPriority) + 1) gcc)
      goose
      betterleaks-push-gate.betterleaks
      lldb
    ]
    ++ lib.optional (lib.meta.availableOn stdenv.hostPlatform blood) blood;
}
