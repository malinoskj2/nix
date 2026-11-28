{ inputs, lib, ... }:
let
  flavors = lib.mapAttrs (
    _: flavor: lib.mapAttrs (_: color: lib.removePrefix "#" color.hex) flavor.colors
  ) (lib.importJSON "${inputs.catppuccin-palette}/palette.json");

  # "rrggbb" -> [ r g b ]
  rgb = hex: lib.genList (i: lib.fromHexString (builtins.substring (i * 2) 2 hex)) 3;

  # 55 -> "0.55", 60 -> "0.6"
  opacity =
    percent:
    assert percent > 0 && percent < 100;
    "0." + lib.removeSuffix "0" (lib.fixedWidthString 2 "0" (toString percent));

  # 55 -> "8c"
  alphaHex =
    percent: lib.toLower (lib.fixedWidthString 2 "0" (lib.toHexString ((percent * 255 + 50) / 100)));

  # "rrggbb" 55 -> "#rrggbb8c"
  withAlpha = hex: percent: "#${hex}${alphaHex percent}";
in
{
  options.palette = lib.mkOption {
    type = lib.types.raw;
    readOnly = true;
    description = "Catppuccin colors as bare `rrggbb` strings, glass opacities and color helpers.";
    default = {
      inherit (flavors) mocha latte;

      # Opacity percentages. Window chrome (title bars, toolbars) is crust glass at `chrome`;
      # content stacks `layer` on a `root` window; text areas are `solid` so blur barely shows.
      glass = {
        chrome = 55;
        layer = 60;
        root = 80;
        solid = 90;
      };

      inherit
        alphaHex
        opacity
        rgb
        withAlpha
        ;
    };
  };
}
