{
  lib,
  makeBinaryWrapper,
  nodejs,
  runCommand,
}:
let
  mcp-lazy =
    runCommand "mcp-lazy"
      {
        nativeBuildInputs = [ makeBinaryWrapper ];
        meta = {
          description = "Answers a stdio MCP server's handshake and catalogs from a build-time capture, starting the server on first use";
          mainProgram = "mcp-lazy";
        };
        passthru = { inherit wrap; };
      }
      ''
        install -Dm644 ${./mcp-lazy.mjs} $out/lib/mcp-lazy.mjs
        makeWrapper ${lib.getExe nodejs} $out/bin/mcp-lazy --add-flags $out/lib/mcp-lazy.mjs
      '';

  # The capture runs the server once in the build, with the environment it gets at runtime.
  wrap =
    {
      name,
      command,
      args ? [ ],
      env ? { },
    }:
    runCommand "${name}-lazy"
      {
        nativeBuildInputs = [ makeBinaryWrapper ];
        meta.mainProgram = name;
      }
      ''
        export HOME=$TMPDIR
        ${lib.concatStrings (lib.mapAttrsToList (k: v: "export ${k}=${lib.escapeShellArg v}\n") env)}
        mkdir -p $out/share/mcp-lazy
        ${lib.getExe mcp-lazy} --capture $out/share/mcp-lazy/${name}.json -- \
          ${lib.escapeShellArgs ([ command ] ++ args)}
        makeWrapper ${lib.getExe mcp-lazy} $out/bin/${name} \
          ${lib.concatStrings (lib.mapAttrsToList (k: v: "--set ${k} ${lib.escapeShellArg v} ") env)}\
          --add-flag --manifest --add-flag $out/share/mcp-lazy/${name}.json --add-flag -- \
          ${lib.concatMapStringsSep " " (arg: "--add-flag ${lib.escapeShellArg arg}") ([ command ] ++ args)}
      '';
in
mcp-lazy
