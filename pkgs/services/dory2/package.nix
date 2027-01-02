{
  callPackage,
  coreutils,
  findutils,
  gcc,
  git,
  glib,
  lib,
  libglvnd,
  ninja,
  nodejs-slim_24,
  openssl,
  patchelf,
  python314,
  runCommand,
  stdenv,
  unstable,
  util-linux,
  uv,
  writeShellApplication,
  writeText,
  zlib,
}:
let
  settings = import ./settings.nix;
  runtimeId = builtins.substring 0 16 (
    builtins.hashString "sha256" (builtins.readFile ./requirements.txt + toString python314)
  );
  environment = ''
    export LD_LIBRARY_PATH="/run/opengl-driver/lib:${
      lib.makeLibraryPath [
        stdenv.cc.cc.lib
        glib
        libglvnd
        openssl
        zlib
      ]
    }''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
    export DORY2_RUNTIME="''${XDG_DATA_HOME:-$HOME/.local/share}/dory2/${runtimeId}"
    export PYTHONNOUSERSITE=1
    unset PYTHONPATH
  '';
  bootstrap = writeShellApplication {
    name = "dory2-bootstrap";
    runtimeInputs = [
      coreutils
      findutils
      gcc
      git
      ninja
      patchelf
      util-linux
      uv
    ];
    text = ''
      case ''${1:-} in
        -h | --help)
          echo 'Usage: dory2-bootstrap'
          echo
          echo 'Installs the pinned vLLM engine that serves Dory 2, once. Downloads several GB.'
          exit
          ;;
      esac
      if (($#)); then
        echo "dory2-bootstrap: takes no arguments, got $1; see dory2-bootstrap --help" >&2
        exit 2
      fi
      ${environment}
      umask 077
      mkdir -p "$(dirname "$DORY2_RUNTIME")"
      exec 9>"$DORY2_RUNTIME.lock"
      flock 9
      if [[ -f $DORY2_RUNTIME/.ready ]]; then
        exit
      fi
      uv venv --allow-existing --python ${lib.getExe python314} "$DORY2_RUNTIME"
      export VLLM_USE_PRECOMPILED=1
      export VLLM_PRECOMPILED_WHEEL_COMMIT=0b5a44fe08c86883a71223ec2920865ca5c1a227
      uv pip sync --link-mode copy --python "$DORY2_RUNTIME/bin/python" ${./requirements.txt}
      while IFS= read -r -d "" executable; do
        if patchelf --print-interpreter "$executable" >/dev/null 2>&1; then
          patchelf --set-interpreter ${stdenv.cc.bintools.dynamicLinker} "$executable"
        fi
      done < <(find "$DORY2_RUNTIME" -type f -executable -print0)
      touch "$DORY2_RUNTIME/.ready"
    '';
  };
  enginePort = 18744;
  swapPort = 18745;
  serve = writeShellApplication {
    name = "dory2-vllm";
    runtimeInputs = [
      gcc
      ninja
    ];
    text = ''
      ${environment}
      if [[ ! -f $DORY2_RUNTIME/.ready ]]; then
        echo "dory2: run dory2-bootstrap to install the inference engine" >&2
        exit 1
      fi
      export DORY2_ENGINE_PORT=${toString enginePort}
      export TRITON_LIBCUDA_PATH=/run/opengl-driver/lib
      export CUDA_HOME="$DORY2_RUNTIME/lib/python${python314.pythonVersion}/site-packages/nvidia/cu13"
      ${builtins.readFile ./serve.sh}
    '';
  };
  localModels = callPackage ../local-models/package.nix { };
  load = writeShellApplication {
    name = "dory2-load";
    runtimeInputs = [ localModels ];
    text = ''
      local-models preflight dory2-4b-nvfp4
      exec local-models run dory2-4b-nvfp4 -- ${lib.getExe serve}
    '';
  };
  swapConfig = writeText "dory2-swap.json" (
    builtins.toJSON {
      healthCheckTimeout = 540;
      sendLoadingState = false;
      logToStdout = "upstream";
      models.dory2-4b-nvfp4 = {
        cmd = lib.getExe load;
        proxy = "http://127.0.0.1:${toString enginePort}";
        checkEndpoint = "/health";
        ttl = 300;
        unloadTimeout = 45;
      };
    }
  );
in
writeShellApplication {
  name = "dory2";
  text = ''
    exec ${lib.getExe nodejs-slim_24} ${./bridge.ts} ${toString settings.port} ${toString swapPort} \
      ${lib.getExe unstable.llama-swap} ${swapConfig}
  '';
  passthru = {
    inherit bootstrap serve swapConfig;
    tests.bridge =
      runCommand "dory2-bridge-tests"
        {
          nativeBuildInputs = [ nodejs-slim_24 ];
        }
        ''
          cp ${./bridge.ts} bridge.ts
          cp ${./bridge.test.ts} bridge.test.ts
          node --test bridge.test.ts
          touch "$out"
        '';
  };
  meta.platforms = [ "x86_64-linux" ];
}
