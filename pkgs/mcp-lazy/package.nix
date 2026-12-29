{
  lib,
  makeBinaryWrapper,
  nodejs-slim,
  runCommand,
  rustPlatform,
}:
let
  mcp-lazy = rustPlatform.buildRustPackage {
    pname = "mcp-lazy";
    version = "1.0.0";

    src = lib.fileset.toSource {
      root = ./.;
      fileset = lib.fileset.unions [
        ./Cargo.lock
        ./Cargo.toml
        ./src
      ];
    };
    cargoLock.lockFile = ./Cargo.lock;

    passthru = {
      inherit wrap;
      tests.protocol = runCommand "mcp-lazy-test" { nativeBuildInputs = [ nodejs-slim ]; } ''
        node ${./test.mjs} ${lib.getExe mcp-lazy}
        touch $out
      '';
    };

    meta = {
      description = "Answers a stdio MCP server's handshake and catalogs from a build-time capture, starting the server on first use";
      mainProgram = "mcp-lazy";
      platforms = lib.platforms.linux;
    };
  };

  exports = lib.concatMapAttrsStringSep "" (k: v: "export ${k}=${lib.escapeShellArg v}\n");

  # The capture runs the server once in the build, with the environment it gets at runtime. A
  # launcher that the build sandbox can't run, such as one that needs bubblewrap, names the
  # command behind it in `capture`.
  wrap =
    {
      name,
      command,
      args ? [ ],
      env ? { },
      capture ? { },
    }:
    let
      captured = {
        inherit command args;
      }
      // capture;
    in
    runCommand "${name}-lazy"
      {
        nativeBuildInputs = [ makeBinaryWrapper ];
        meta.mainProgram = name;
      }
      ''
        export HOME=$TMPDIR
        ${exports (env // captured.env or { })}
        mkdir -p $out/share/mcp-lazy
        ${lib.getExe mcp-lazy} --capture $out/share/mcp-lazy/${name}.json -- \
          ${lib.escapeShellArgs ([ captured.command ] ++ captured.args)}
        makeWrapper ${lib.getExe mcp-lazy} $out/bin/${name} \
          ${lib.concatMapAttrsStringSep "" (k: v: "--set ${k} ${lib.escapeShellArg v} ") env}\
          --add-flag --manifest --add-flag $out/share/mcp-lazy/${name}.json --add-flag -- \
          ${lib.concatMapStringsSep " " (arg: "--add-flag ${lib.escapeShellArg arg}") ([ command ] ++ args)}
      '';
in
mcp-lazy
