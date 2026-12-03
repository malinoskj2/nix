{
  lib,
  stdenv,
  fetchFromGitHub,
  cmake,
  ninja,
  python3,
  git,
}:
stdenv.mkDerivation (finalAttrs: {
  pname = "goose";
  version = "0-unstable-2026-12-01";

  src = fetchFromGitHub {
    owner = "aardappel";
    repo = "goose";
    rev = "3fcfb2fd38d8b96d21d7e6baa32c666ce0d60d22";
    hash = "sha256-efTWtLhaGAODpqnU0OXi+ATsaFCr+xLJPtpo2MJI8TQ=";
  };

  nativeBuildInputs = [
    cmake
    ninja
  ];
  cmakeFlags = [
    "-DGOOSE_VERSION=${finalAttrs.version}"
    "-DGOOSE_TCC_LIB_PATH=${placeholder "out"}/lib/goose/tcclib"
    "-DGOOSE_STDLIB_PATH=${placeholder "out"}/share/goose/stdlib"
  ];

  doCheck = true;
  nativeCheckInputs = [
    python3
    git
  ];
  checkPhase = ''
    runHook preCheck
    export HOME="$TMPDIR/home"
    mkdir -p "$HOME"
    (cd .. && python3 test/run_tests.py --exe build/goose -j "$NIX_BUILD_CORES")
    runHook postCheck
  '';

  installPhase = ''
    runHook preInstall
    install -Dm755 goose "$out/bin/goose"
    mkdir -p "$out/lib/goose" "$out/share/goose"
    cp -r tcclib "$out/lib/goose/"
    cp -r ../stdlib "$out/share/goose/"
    runHook postInstall
  '';

  meta = {
    description = "Memory-safe systems programming language by Wouter van Oortmerssen";
    homepage = "https://github.com/aardappel/goose";
    license = lib.licenses.asl20;
    mainProgram = "goose";
    platforms = [
      "aarch64-linux"
      "x86_64-linux"
    ];
  };
})
