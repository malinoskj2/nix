{ pkgs, crane }:
let
  # The hosts install agent CLIs from pkgs.unstable; wrappers use those builds.
  callPackage = pkgs.newScope {
    craneLib = crane.mkLib pkgs;
    inherit (pkgs.unstable)
      claude-code
      codex
      grok-build
      ;
  };

  # Built-ins only: the overlay passes its final pkgs, so the names can't depend on pkgs.lib.
  subdirectories =
    directory:
    let
      entries = builtins.readDir directory;
    in
    builtins.map (name: directory + "/${name}") (
      builtins.filter (name: entries.${name} == "directory") (builtins.attrNames entries)
    );
  packages = builtins.filter (directory: builtins.pathExists (directory + "/package.nix")) (
    builtins.concatMap subdirectories (subdirectories ./.)
  );
in
builtins.mapAttrs (
  name: directories:
  if builtins.length directories == 1 then
    callPackage (builtins.head directories + "/package.nix") { }
  else
    throw "pkgs/ has ${name} in more than one group"
) (builtins.groupBy baseNameOf packages)
