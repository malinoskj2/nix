{
  lib,
  fetchFromGitHub,
  cudaPackages_13_0,
  cmake,
  ninja,
  python3,
  makeWrapper,
}:
let
  cudaPackages = cudaPackages_13_0;
  version = "0.2.13";
  rev = "d2f096475817d4666c364c820b0ca830f751cfc5";
  llamaCpp = fetchFromGitHub {
    owner = "ggml-org";
    repo = "llama.cpp";
    rev = "3cf03257f219afbe7334045ff7c6a06ac68c627d";
    hash = "sha256-SRGoXa+4ACBCB3eaG9XFYhMN1i0FyPEy9Rrer+dFGYI=";
  };
  python = python3.withPackages (
    ps: with ps; [
      numpy
      jinja2
      regex
      pyyaml
      tqdm
      requests
      pillow
      psutil
      truststore
    ]
  );
in
cudaPackages.backendStdenv.mkDerivation {
  pname = "strata-dsv41";
  inherit version;

  src = fetchFromGitHub {
    owner = "Niko1221";
    repo = "Strata";
    inherit rev;
    hash = "sha256-ygLtDYyrwfRKez46xKnPkO7BtY0Q4uMwxlvh3JyUHbE=";
  };

  nativeBuildInputs = [
    cmake
    ninja
    makeWrapper
    cudaPackages.cuda_nvcc
  ];
  buildInputs = with cudaPackages; [
    cuda_cudart
    cuda_cccl
    libcublas
  ];

  cmakeFlags = [
    (lib.cmakeBool "STRATA_ENABLE_CUDA" true)
    (lib.cmakeBool "STRATA_BUILD_DSV41" true)
    (lib.cmakeBool "STRATA_BUILD_TESTS" false)
    (lib.cmakeBool "STRATA_NATIVE_EXPERTS" true)
    (lib.cmakeBool "STRATA_PORTABLE" true)
    (lib.cmakeBool "GGML_CCACHE" false)
    (lib.cmakeFeature "CMAKE_CUDA_ARCHITECTURES" "120")
    (lib.cmakeFeature "STRATA_BUILD_ID" (builtins.substring 0 9 rev))
    (lib.cmakeFeature "STRATA_GGML_DIR" "${llamaCpp}")
  ];

  ninjaFlags = [ "strata-dsv41" ];

  installPhase = ''
    runHook preInstall

    install -Dm755 strata-dsv41 "$out/bin/strata-dsv41"
    share="$out/share/strata-dsv41"
    mkdir -p "$share"
    cp -r ../serve ../strata_control ../tools ../data "$share/"

    makeWrapper ${python.interpreter} "$out/bin/strata-dsv41-server" \
      --add-flags "$share/serve/server.py" \
      --prefix LD_LIBRARY_PATH : /run/opengl-driver/lib
    makeWrapper ${python.interpreter} "$out/bin/strata-dsv41-pack" \
      --add-flags "$share/tools/dsv41/pack_gguf.py"

    licenses="$out/share/licenses/strata-dsv41"
    install -Dm644 ../LICENSE "$licenses/LICENSE"
    install -Dm644 ${llamaCpp}/LICENSE "$licenses/llama.cpp/LICENSE"
    for dir in ../third_party/*/; do
      for file in "$dir"LICENSE* "$dir"NOTICE*; do
        if [ -f "$file" ]; then
          install -Dm644 "$file" "$licenses/third_party/$(basename "$dir")/$(basename "$file")"
        fi
      done
    done

    runHook postInstall
  '';

  meta = {
    description = "Strata DeepSeek V4.1 Flash inference engine for CUDA";
    homepage = "https://github.com/Niko1221/Strata/releases/tag/v0.2.13";
    license = lib.licenses.mit;
    platforms = [ "x86_64-linux" ];
    mainProgram = "strata-dsv41";
  };
}
