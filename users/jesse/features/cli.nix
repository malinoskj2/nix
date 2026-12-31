{ pkgs, ... }:
{
  imports = [ ../media-gallery.nix ];

  programs.tealdeer = {
    enable = true;
    settings.updates.auto_update = true;
  };

  home.packages = with pkgs; [
    ai-usage
    git-open-branch
    google-flow-usage
    markdown-to-pdf
    pubip

    bc
    duf
    envsubst
    eza
    fd
    file
    gnupg
    jq
    neovim
    nmap
    nssTools
    p7zip
    pandoc
    ripgrep
    sops
    ssh-to-age
    tokei
    tree
    unrar
    whois
    zip
  ];

  services.gpg-agent = {
    enable = true;
    defaultCacheTtl = 50400;
    maxCacheTtl = 50400;
  };
}
