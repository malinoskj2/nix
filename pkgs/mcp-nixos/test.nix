{
  callPackage,
  lib,
  mcp-nixos,
  nodejs-slim,
  runCommand,
  writeShellScriptBin,
}:
let
  inherit ((callPackage ./settings.nix { }).mcpServers.nixos) command;
in
runCommand "nixos-mcp-test"
  {
    nativeBuildInputs = [
      nodejs-slim
      (writeShellScriptBin "nix" ''
        : >"$NIX_RAN"
        echo '{"inputs":{}}'
      '')
    ];
  }
  ''
    export HOME=$TMPDIR FASTMCP_CHECK_FOR_UPDATES=off
    node ${./test.mjs} ${lib.getExe mcp-nixos} ${lib.escapeShellArg command}
    touch $out
  ''
