{
  imports = [
    ../alacritty.nix
    ../claude
    ../codex
    ../fastfetch
    ../starship.nix
    ../zsh.nix

    ./palette.nix
    ./session.nix
  ];

  programs.home-manager.enable = true;
}
