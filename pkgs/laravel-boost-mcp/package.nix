{
  coreutils,
  lib,
  linkFarm,
  mcp-lazy,
  nodejs-slim,
  php,
  runCommand,
  writeShellApplication,
  writeShellScriptBin,
  writeText,
  trustedBoostProjects ? [ ],
  # Docker puts this file in every container and nothing puts it on a host, where a project's PHP
  # must never run.
  containerMarker ? "/.dockerenv",
}:
let
  # `initialize` is answered before any PHP runs, so this repeats what Boost says there. Every
  # laravel/mcp release that a Boost release accepts speaks this protocol version.
  boost.initialize = {
    protocolVersion = "2025-06-18";
    capabilities = {
      tools = { };
      resources = { };
      prompts = { };
    };
    serverInfo = {
      name = "Laravel Boost";
      version = "0.0.1";
    };
    instructions = "Laravel ecosystem MCP server offering database schema access, error logs, semantic documentation search, and more. Boost helps with code generation.";
  };
  noTools = {
    initialize = {
      protocolVersion = "2025-11-25";
      capabilities.tools = { };
      serverInfo = {
        name = "Laravel Boost";
        version = "0.0.1";
      };
    };
    results."tools/list".tools = [ ];
  };
  manifests = linkFarm "laravel-boost-lazy" (
    lib.mapAttrs'
      (
        name: manifest:
        lib.nameValuePair "share/mcp-lazy/${name}.json" (
          writeText "${name}.json" (builtins.toJSON manifest)
        )
      )
      {
        laravel-boost = boost;
        no-tools = noTools;
      }
  );

  launcher =
    {
      marker,
      fallbackPhp,
      projects,
    }:
    writeShellApplication {
      name = "laravel-boost-mcp";
      text = ''
        MCP_LAZY=${lib.getExe mcp-lazy}
        MANIFESTS=${manifests}/share/mcp-lazy
        FALSE=${lib.getExe' coreutils "false"}
        CONTAINER_MARKER=${marker}
        FALLBACK_PHP=${lib.getExe fallbackPhp}
        TRUSTED_PROJECTS=(${projects})
      ''
      + builtins.readFile ./laravel-boost-mcp.sh;
      passthru.tests.launcher =
        runCommand "laravel-boost-mcp-test"
          {
            nativeBuildInputs = [ nodejs-slim ];
            CONTAINER = lib.getExe (launcher {
              marker = "${./package.nix}";
              fallbackPhp = fakePhp;
              projects = ''"$TMPDIR/approved"'';
            });
            HOST = lib.getExe (launcher {
              marker = "/absent";
              fallbackPhp = fakePhp;
              projects = ''"$TMPDIR/approved"'';
            });
            FAKE_PHP = fakePhp;
          }
          ''
            node ${./test.mjs}
            touch $out
          '';
      meta = {
        description = "Runs Boost in explicitly trusted Laravel projects in the agent sandbox";
        platforms = lib.platforms.linux;
      };
    };

  fakePhp = writeShellScriptBin "php" ''
    exec ${lib.getExe nodejs-slim} ${./fake-boost.mjs} "$0" "$@"
  '';
in
launcher {
  marker = containerMarker;
  fallbackPhp = php;
  projects = lib.escapeShellArgs trustedBoostProjects;
}
