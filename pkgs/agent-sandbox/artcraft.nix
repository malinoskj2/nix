{ lib, unstable }:
let
  # These are available together at the existing unstable pin.
  apps = {
    filmcraft = [ "mcp" ];
    lightcraft = [
      "mcp"
      "--compact"
    ];
    pdfcraft = [
      "mcp"
      "--compact"
    ]
    ++ workspaceRoots;
    photocraft = [
      "mcp"
      "--no-gpu"
    ]
    ++ workspaceRoots;
    soundcraft = [ "mcp" ] ++ workspaceRoots;
    vectorcraft = [ "mcp" ] ++ workspaceRoots;
  };
  workspaceRoots = [
    "--automation-read-root"
    "."
    "--automation-write-root"
    "."
  ];
  stdio = lib.mapAttrs (name: args: {
    command = lib.getExe' unstable.${name} "${name}-cli";
    inherit args;
  }) apps;
in
{
  packages = map (name: unstable.${name}) (builtins.attrNames apps);
  inherit stdio;
  opencode = lib.mapAttrs (_: server: {
    type = "local";
    command = [ server.command ] ++ server.args;
  }) stdio;
}
