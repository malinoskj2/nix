{
  basalt,
  basalt-aktor,
  esbuild,
  fetchFromGitHub,
  ffmpeg,
  gpu-scheduler,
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
  engine = basalt.overrideAttrs {
    version = "0.7.2";
    src = fetchFromGitHub {
      owner = "jesdga95";
      repo = "basalt";
      tag = "v0.7.2";
      hash = "sha256-XL+FJri0ESYZNHGE+plkNxU4AdAB1q+jVQsAbRKDewY=";
    };
    installCheckPhase = ''
      $out/bin/basalt --version | grep -Fx v0.7.2
    '';
  };
  source = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ./main.ts
      ./bridge.ts
      ./bridge.test.ts
      ./profile.ts
      ./key.ts
      ./key.test.ts
      ./verification.ts
      ./verification.test.ts
      ./verify.ts
      ./profile.test.ts
      ./opencode.test.ts
      ./opencode-proof.ts
      ./opencode.json
      ./lifecycle.test.ts
      ./fake-engine.fixture.ts
      ./opencode-engine.fixture.ts
      ../gpu-scheduler/linux.ts
      ../gpu-scheduler/supervise.ts
    ];
  };
  runtime = runCommand "basalt-a3b-runtime" { nativeBuildInputs = [ esbuild ]; } ''
    mkdir -p "$out"
    esbuild ${source}/basalt-a3b/main.ts ${source}/basalt-a3b/verify.ts \
      --bundle --platform=node --target=node24 --format=esm --out-extension:.js=.mjs --outdir="$out"
    ln -s ${gpu-scheduler.linux} "$out/linux.node"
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
        gpu-scheduler
        local-models
        unstable.opencode
      ];
      text = ''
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
          cp -r ${source}/* .
          chmod -R u+w .
          ln -s ${gpu-scheduler.linux} gpu-scheduler/linux.node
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
    description = "Lazy Basalt A3B uncensored loopback service, outside the GPU scheduler";
    platforms = [ "x86_64-linux" ];
    mainProgram = "basalt-a3b";
  };
}
