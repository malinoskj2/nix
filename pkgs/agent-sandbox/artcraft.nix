{
  lib,
  mcp-lazy,
  unstable,
}:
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
  servers = toStdio (unrooted // lib.mapAttrs (_: args: args ++ workspaceRoots) rooted);
  # `server` may be a launcher, so the capture always runs the app itself. Codex and Antigravity
  # merge these settings into their own files, where an empty list replaces saved arguments.
  lazy = name: server: {
    command = lib.getExe (
      mcp-lazy.wrap (
        server
        // {
          name = "${name}-mcp";
          capture = servers.${name};
        }
      )
    );
    args = [ ];
  };
in
{
  packages = map (name: unstable.${name}) (builtins.attrNames (rooted // unrooted));
  inherit lazy;
  rootedStdio = toStdio rooted;
  unrootedStdio = toStdio unrooted;
  stdio = lib.mapAttrs lazy servers;
  toOpenCode = lib.mapAttrs (
    _: server: {
      type = "local";
      command = [ server.command ] ++ (server.args or [ ]);
    }
  );
}
