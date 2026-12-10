{
  lib,
  fetchFromGitHub,
  cudaPackages_13_0,
  cmake,
  ninja,
  python3,
  makeWrapper,
  autoAddDriverRunpath,
  runCommand,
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
cudaPackages.backendStdenv.mkDerivation (finalAttrs: {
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

  passthru = {
    inherit python;
    # Generated packs record this identity. The converter's sources tell a change under one version
    # apart, and dependency-only rebuilds keep it. The build that made the packs before the
    # fingerprint was recorded keeps its bare name.
    packIdentity = runCommand "basalt-pack-identity" { } ''
      identity=${finalAttrs.pname}-${finalAttrs.version}
      fingerprint=$(bash ${./converter-fingerprint.sh} ${finalAttrs.src})
      if [ "$identity:$fingerprint" != basalt-0.6.2-unstable-2026-12-05:c36328762baa856d ]; then
        identity+=+convert-$fingerprint
      fi
      printf '%s' "$identity" >"$out"
    '';
    tests.packIdentity = runCommand "basalt-pack-identity-test" { } ''
      fingerprint() { bash ${./converter-fingerprint.sh} "$1"; }
      cp -r --no-preserve=mode ${finalAttrs.src} src
      before=$(fingerprint src)
      echo >>src/tools/convert/test_convert.py
      echo >>src/tools/migrations/basalt_v1_to_v2.py
      echo >>src/tools/vision/vision.cpp
      [ "$(fingerprint src)" = "$before" ]
      for changed in tools/convert/convert.py tools/model_file.py data/draft-vocab/qwen4-mtp.txt; do
        cp -r --no-preserve=mode ${finalAttrs.src} changed
        echo >>"changed/$changed"
        [ "$(fingerprint changed)" != "$before" ] || { echo "$changed did not change the fingerprint" >&2; exit 1; }
        rm -rf changed
      done
      if [ ${finalAttrs.pname}-${finalAttrs.version} = basalt-0.6.2-unstable-2026-12-05 ]; then
        [ "$(cat ${finalAttrs.passthru.packIdentity})" = basalt-0.6.2-unstable-2026-12-05 ] || {
          echo "the existing pack's identity changed; it would be converted again" >&2
          exit 1
        }
      fi
      touch "$out"
    '';
  };

  meta = {
    description = "Basalt: local LLM inference engine for NVIDIA Blackwell GPUs, built for Qwen 4's qwen4exp architecture";
    homepage = "https://github.com/jesdga95/basalt";
    license = lib.licenses.mit;
    platforms = [ "x86_64-linux" ];
    mainProgram = "basalt-server";
  };
})
