{ lib, unstable }:
let
  # These are available together at the existing unstable pin.
  unrooted = {
    filmcraft = [ "mcp" ];
    lightcraft = [
      "mcp"
      "--compact"
    ];
  };
  rooted = {
    pdfcraft = [
      "mcp"
      "--compact"
    ];
    photocraft = [
      "mcp"
      "--no-gpu"
    ];
    soundcraft = [ "mcp" ];
    vectorcraft = [ "mcp" ];
  };
  workspaceRoots = [
    "--automation-read-root"
    "."
    "--automation-write-root"
    "."
  ];
  toStdio = lib.mapAttrs (
    name: args: {
      command = lib.getExe' unstable.${name} "${name}-cli";
      inherit args;
    }
  );
in
{
  packages = map (name: unstable.${name}) (builtins.attrNames (rooted // unrooted));
  rootedStdio = toStdio rooted;
  unrootedStdio = toStdio unrooted;
  stdio = toStdio (unrooted // lib.mapAttrs (_: args: args ++ workspaceRoots) rooted);
  toOpenCode = lib.mapAttrs (
    _: server: {
      type = "local";
      command = [ server.command ] ++ (server.args or [ ]);
    }
  );
}
