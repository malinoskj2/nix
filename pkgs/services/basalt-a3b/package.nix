{
  basalt,
  basalt-aktor,
  callPackage,
  esbuild,
  ffmpeg,
  lib,
  local-models,
  nodejs-slim_24,
  runCommand,
  socat,
  stdenv,
  unstable,
  writeShellApplication,
}:
let
  native = callPackage ../model-supervisor { };
  engine = basalt;
  source =
    withTests:
    lib.fileset.toSource {
      root = ../.;
      fileset = lib.fileset.unions (
        [
          ./main.ts
          ./bridge.ts
          ./profile.ts
          ./key.ts
          ./verification.ts
          ./verify.ts
          ./opencode-proof.ts
          ../model-supervisor/linux.ts
          ../model-supervisor/supervise.ts
        ]
        ++ lib.optionals withTests [
          ./opencode.json
          (lib.fileset.fileFilter (
            file: lib.hasSuffix ".test.ts" file.name || lib.hasSuffix ".fixture.ts" file.name
          ) ./.)
        ]
      );
    };
  runtime = runCommand "basalt-a3b-runtime" { nativeBuildInputs = [ esbuild ]; } ''
    mkdir -p "$out"
    esbuild ${source false}/basalt-a3b/main.ts ${source false}/basalt-a3b/verify.ts \
      --bundle --platform=node --target=node24 --format=esm --out-extension:.js=.mjs --outdir="$out"
    ln -s ${native} "$out/linux.node"
  '';
in
writeShellApplication {
  name = "basalt-a3b";
  runtimeInputs = [
    engine
    local-models
    unstable.llama-swap
  ];
  text = ''
    export BASALT_A3B_SSD_ROOTS="''${BASALT_A3B_SSD_ROOTS:-/mnt/scratch/models/tier-cache:''${XDG_DATA_HOME:-$HOME/.local/share}/model-stores/install/tier-cache}"
    export BASALT_A3B_AKTOR_SERVER=${basalt-aktor}/bin/basalt-server
    export LD_LIBRARY_PATH="${lib.makeLibraryPath [ ffmpeg ]}''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
    exec ${lib.getExe nodejs-slim_24} ${runtime}/main.mjs "$@"
  '';
  passthru = {
    inherit engine runtime;
    aktorEngine = basalt-aktor;
    verify = writeShellApplication {
      name = "basalt-a3b-verify";
      runtimeInputs = [
        local-models
        unstable.opencode
      ];
      text = ''
        case ''${1:-} in
          -h | --help)
            echo 'Usage: basalt-a3b-verify OUTPUT_DIRECTORY'
            echo
            echo 'Runs the installed service through real requests and a 15-minute idle unload, and writes the evidence to OUTPUT_DIRECTORY.'
            exit
            ;;
        esac
        if [[ $# != 1 || -z $1 || $1 == -* ]]; then
          echo 'basalt-a3b-verify: give one OUTPUT_DIRECTORY; see basalt-a3b-verify --help' >&2
          exit 2
        fi
        export PATH="$PATH:/run/opengl-driver/bin:/usr/bin"
        exec ${lib.getExe nodejs-slim_24} ${runtime}/verify.mjs "$1" ${./opencode.json}
      '';
    };
    tests.profile =
      runCommand "basalt-a3b-tests"
        {
          nativeBuildInputs = [
            nodejs-slim_24
            socat
            unstable.llama-swap
            unstable.opencode
          ];
        }
        ''
          cp -r ${source true}/* .
          chmod -R u+w .
          ln -s ${native} model-supervisor/linux.node
          node --test basalt-a3b/*.test.ts
          touch "$out"
        '';
  };
  passthru.tests.ffmpeg =
    runCommand "basalt-a3b-ffmpeg-test" { nativeBuildInputs = [ stdenv.cc ]; }
      ''
        c++ -std=c++17 -I${engine.src}/include \
          ${engine.src}/tests/vision/ffmpeg_load_test.cpp \
          ${engine.src}/src/vision/ffmpeg_api.cpp \
          ${engine.src}/src/platform/dynlib.cpp -ldl -o ffmpeg-load-test
        LD_LIBRARY_PATH=${lib.makeLibraryPath [ ffmpeg ]} ./ffmpeg-load-test > result.log
        cat result.log
        grep -F 'VIDEO on FFmpeg ' result.log
        touch "$out"
      '';
  passthru.tests.media = runCommand "basalt-a3b-image-policy-test" { } ''
    export PYTHONDONTWRITEBYTECODE=1
    export PYTHONPATH=${engine.src}
    ${engine.python.interpreter} -m unittest serve.tests.test_image_sources.RemoteOnly
    touch "$out"
  '';
  meta = {
    description = "Lazy Basalt A3B uncensored loopback service";
    platforms = [ "x86_64-linux" ];
    mainProgram = "basalt-a3b";
  };
}
