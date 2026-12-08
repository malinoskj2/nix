{
  lib,
  fetchFromGitHub,
  cudaPackages_13_0,
  cmake,
  ninja,
  python3,
  makeWrapper,
  autoAddDriverRunpath,
}:
let
  # Basalt's release archives build with CUDA 13.0, and its CMake refuses anything older.
  cudaPackages = cudaPackages_13_0;
  python = python3.withPackages (
    ps: with ps; [
      numpy
      jinja2
      markupsafe
      regex
      pyyaml
      tqdm
      pillow
      pypdf
      psutil
    ]
  );
in
cudaPackages.backendStdenv.mkDerivation (_finalAttrs: {
  pname = "basalt";
  # Qwen4-35B-A3B is only on main after the v0.6.2 tag.
  version = "0.6.2-unstable-2026-12-05";

  src = fetchFromGitHub {
    owner = "jesdga95";
    repo = "basalt";
    rev = "23aeb8e02fb6e87525892d00ccc547fbdacd7153";
    hash = "sha256-J7A9FDOAiawx/DgT40zRtOQKbiT4sfon26x48I5V9cQ=";
  };

  nativeBuildInputs = [
    cmake
    ninja
    makeWrapper
    python3
    cudaPackages.cuda_nvcc
    autoAddDriverRunpath
  ];
  buildInputs = with cudaPackages; [
    cuda_cudart
    cuda_cccl
    libcublas
  ];

  # Only Qwen 4's architecture: every other model's kernels are most of the build time.
  cmakeFlags = [
    (lib.cmakeFeature "BASALT_MODELS" "qwen4exp")
    (lib.cmakeFeature "CMAKE_CUDA_ARCHITECTURES" "120")
    (lib.cmakeBool "BUILD_TESTING" false)
    (lib.cmakeBool "BASALT_NVTX" false)
  ];

  # The engine finds serve/, tools/ and data/ in the directory above its binary, and builds into the source tree's bin/.
  installPhase = ''
    runHook preInstall
    root=$out/share/basalt
    mkdir -p $root $out/bin
    cp -r ../bin ../serve ../tools ../data $root/
    install -Dm644 ../LICENSE ../THIRD_PARTY_LICENSES -t $out/share/licenses/basalt
    for program in basalt basalt-bench basalt-probe basalt-vision; do
      if [ -x $root/bin/$program ]; then ln -s $root/bin/$program $out/bin/$program; fi
    done
    makeWrapper $root/bin/basalt $out/bin/basalt-server \
      --add-flags "serve --python ${python.interpreter}" \
      --prefix LD_LIBRARY_PATH : /run/opengl-driver/lib
    makeWrapper ${python.interpreter} $out/bin/basalt-convert \
      --add-flags "$root/tools/convert/convert.py"
    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    $out/bin/basalt --version | grep -F 0.6.2
  '';

  passthru = { inherit python; };

  meta = {
    description = "Basalt: local LLM inference engine for NVIDIA Blackwell GPUs, built for Qwen 4's qwen4exp architecture";
    homepage = "https://github.com/jesdga95/basalt";
    license = lib.licenses.mit;
    platforms = [ "x86_64-linux" ];
    mainProgram = "basalt-server";
  };
})
