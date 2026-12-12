{
  lib,
  esbuild,
  game-stream,
  nodejs-slim_24,
  runCommand,
  stdenv,
  symlinkJoin,
  writeShellScriptBin,
}:
let
  source = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.fileFilter (file: file.hasExt "ts" || file.name == "native.c") ./.;
  };
  runtime = stdenv.mkDerivation {
    pname = "gpu-scheduler-runtime";
    version = "1";
    src = source;
    nativeBuildInputs = [ esbuild ];
    buildPhase = ''
      runHook preBuild
      mkdir build
      esbuild main.ts --bundle --splitting --format=esm --out-extension:.js=.mjs \
        --platform=node --target=node24 --outdir=build
      $CC -shared -fPIC -O2 -Wall -Wextra -Werror \
        -I${lib.getDev nodejs-slim_24}/include/node native.c -o build/linux.node
      runHook postBuild
    '';
    installPhase = ''
      runHook preInstall
      mkdir -p "$out"
      cp build/* "$out/"
      runHook postInstall
    '';
  };
  command =
    name: action:
    writeShellScriptBin name ''
      export PATH="$PATH:/run/opengl-driver/bin:/usr/bin"
      ${lib.optionalString (action == "decode") ''
        if [[ -n "${"$"}{GPU_LEASE_ID:-}" ]]; then
          GPU_DECODE_INHERITED_FDS=
          for entry in /proc/$$/fd/[0-9]*; do
            [[ -e "$entry" ]] && GPU_DECODE_INHERITED_FDS+=" ${"$"}{entry##*/}"
          done
          export GPU_DECODE_INHERITED_FDS
        fi
      ''}
      ${lib.optionalString (action == "encode") ''
        unset NODE_OPTIONS LD_PRELOAD LD_AUDIT LD_LIBRARY_PATH
        export GPU_ENCODE_PROGRAM=${lib.getExe game-stream}
      ''}
      exec ${lib.getExe nodejs-slim_24} ${runtime}/main.mjs ${action} "$@"
    '';
in
lib.fix (
  package:
  symlinkJoin {
    name = "gpu-scheduler";
    paths = [
      (command "gpu-run" "run")
      (command "gpu-game" "game")
      (command "gpu-status" "status")
      (command "gpu-decode" "decode")
      (command "gpu-encode" "encode")
      (command "gpu-scheduler-telemetry" "serve-telemetry")
    ];
    passthru.linux = "${runtime}/linux.node";
    passthru.tests.scheduler =
      runCommand "gpu-scheduler-tests"
        {
          nativeBuildInputs = [
            nodejs-slim_24
            stdenv.cc
          ];
        }
        ''
          cp ${source}/*.ts .
          ln -s ${runtime}/linux.node linux.node
          $CC -shared -fPIC -O2 -Wall -Wextra -Werror \
            -I${lib.getDev nodejs-slim_24}/include/node ${./test-listener.c} -o test-listener.node
          export GPU_TEST_BIN_DIR=${package}/bin
          export GPU_TEST_SHELL=${stdenv.shell}
          node --test *.test.ts
          touch "$out"
        '';
    meta = {
      description = "Coordinate shared VRAM reservations and exclusive GPU workloads across host and sandboxes";
      platforms = lib.platforms.linux;
    };
  }
)
