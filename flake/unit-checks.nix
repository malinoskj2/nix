{ lib, pkgs }:
# Per unit rather than per file: a derivation per file cost more in Nix's per-build overhead
# than the reruns it saved.
{
  name,
  include ? _: true,
  context ? _: [ ],
  nativeBuildInputs ? [ ],
  script,
}:
let
  root = ../.;
  relative = file: lib.removePrefix "${toString root}/" (toString file);
  unitOf =
    path:
    let
      parts = lib.splitString "/" path;
      depth = lib.length parts;
      top = lib.head parts;
    in
    if (top == "pkgs" || top == "hosts") && depth > 2 then
      lib.concatStringsSep "/" (lib.take 2 parts)
    else if top == "users" && depth > 3 then
      lib.concatStringsSep "/" (lib.take 3 parts)
    else if depth > 1 then
      top
    else
      "top-level";
  files = lib.filter include (map relative (lib.filesystem.listFilesRecursive root));
  units = lib.groupBy unitOf files;
  slug = unit: lib.strings.sanitizeDerivationName (lib.replaceStrings [ "/" ] [ "-" ] unit);
  check =
    unit: paths:
    pkgs.runCommandLocal "${name}-${slug unit}"
      {
        inherit nativeBuildInputs;
        src = lib.fileset.toSource {
          inherit root;
          fileset = lib.fileset.unions (
            map (path: root + "/${path}") (lib.unique (paths ++ lib.concatMap context paths))
          );
        };
        files = lib.concatStringsSep "\n" paths;
      }
      ''
        cp -r --no-preserve=mode "$src" tree
        cd tree
        ${script}
        touch "$out"
      '';
in
pkgs.linkFarm name (
  lib.mapAttrsToList (unit: paths: {
    name = slug unit;
    path = check unit paths;
  }) units
)
