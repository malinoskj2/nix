{ pkgs, ... }:
{
  home.pointerCursor = {
    enable = true;
    package = pkgs.openzone-cursors;
    name = "OpenZone_White_Slim";
    size = 24;
    gtk.enable = true;
  };

  gtk.enable = true;
}
