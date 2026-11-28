{ pkgs, ... }:
{
  home.packages = with pkgs; [
    clang
    betterleaks-push-gate.betterleaks
    lldb
  ];
}
