{
  lib,
  basalt,
  fetchFromGitHub,
}:
basalt.overrideAttrs (old: {
  pname = "basalt-aktor";
  # aktor-lab/Qwen4-Basalt-NVFP4's ENGINE_PIN.json pins this commit for the RTX 5090 (qwen4-nvfp4-rtx5090).
  version = "0.6.2-aktor-rtx5090-unstable-2026-12-08";
  src = fetchFromGitHub {
    owner = "Maxrio9";
    repo = "basalt";
    rev = "63b439c998e2352d31b1dd4d4dc399c2fe787dc2";
    hash = "sha256-HYkSNIutHioYhge4u4agNFO2mvsKMcGsYSL6RcRiQeQ=";
  };
  # The fork predates Muse Glimmer, uv.lock, the start check and dlopened cuBLAS.
  cmakeFlags = map (
    flag:
    if lib.hasPrefix "-DBASALT_MODELS:" flag then lib.cmakeFeature "BASALT_MODELS" "qwen4exp" else flag
  ) (lib.remove (lib.cmakeBool "BASALT_PYTHON_ENV" false) old.cmakeFlags);
  postPatch = null;
  postInstall = null;
  postFixup = null;
  installCheckPhase = ''
    $out/bin/basalt --version | grep -F 0.6.2
  '';
  meta = old.meta // {
    description = "aktor-lab's Basalt fork for Qwen 4 NVFP4 on the RTX 5090 (sm_120)";
    homepage = "https://github.com/Maxrio9/basalt/tree/qwen4-nvfp4-rtx5090";
  };
})
