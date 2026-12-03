{ pkgs, ... }:
{
  home.packages = with pkgs; [
    clang
    goose
    betterleaks-push-gate.betterleaks
    lldb
  ];
}
