{
  config,
  lib,
  ...
}:
let
  inherit (config.palette) mocha rgb;
  mkModule = type: color: {
    inherit type;
    keyColor = "#${color}";
  };
  swatch = color: "{#48;2;${lib.concatMapStringsSep ";" toString (rgb color)}}   ";

  # The colors module only shows the 16 ANSI colors, which have no peach.
  # Two identical rows make each swatch a block rather than a thin stripe.
  swatchRow = {
    type = "custom";
    format =
      lib.concatMapStrings swatch [
        mocha.red
        mocha.peach
        mocha.yellow
        mocha.green
        mocha.teal
        mocha.blue
        mocha.lavender
        mocha.mauve
        mocha.pink
      ]
      + "{#}";
  };
in
{
  programs.fastfetch = {
    enable = true;
    settings = {
      display = {
        separator = "  ";
        color = {
          title = "#${mocha.mauve}";
          output = "#${mocha.text}";
          separator = "#${mocha.overlay0}";
        };
      };
      modules = [
        "title"
        "separator"
        (mkModule "os" mocha.mauve)
        (mkModule "host" mocha.pink)
        (mkModule "kernel" mocha.peach)
        (mkModule "uptime" mocha.yellow)
        (mkModule "packages" mocha.teal)
        (mkModule "shell" mocha.lavender)
        (mkModule "display" mocha.mauve)
        (mkModule "wm" mocha.pink)
        (mkModule "theme" mocha.peach)
        (mkModule "icons" mocha.yellow)
        (mkModule "font" mocha.teal)
        (mkModule "cursor" mocha.lavender)
        (mkModule "terminal" mocha.mauve)
        (mkModule "terminalfont" mocha.pink)
        (mkModule "cpu" mocha.peach)
        (mkModule "gpu" mocha.yellow)
        (mkModule "memory" mocha.teal)
        (mkModule "swap" mocha.lavender)
        (mkModule "disk" mocha.mauve)
        (mkModule "localip" mocha.pink)
        (mkModule "locale" mocha.peach)
        "break"
        swatchRow
        swatchRow
      ];
      logo = {
        type = "file";
        source = ./nixos.txt;
        padding.right = 2;
        color = {
          "1" = "#${mocha.mauve}";
          "2" = "#${mocha.pink}";
          "3" = "#${mocha.peach}";
          "4" = "#${mocha.yellow}";
          "5" = "#${mocha.teal}";
          "6" = "#${mocha.lavender}";
        };
      };
    };
  };
}
