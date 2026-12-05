{
  lib,
  stdenv,
  fetchFromGitHub,
  cmake,
  ninja,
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

  patches = [ ./worker-stack-arena.patch ];

  # Keep explicit compiler selections and prefer Clang during PATH discovery.
  postPatch = ''
    substituteInPlace src/toolchain.h \
      --replace-fail '{ "cc", "gcc", "clang" }' '{ "clang", "cc", "gcc" }' \
      --replace-fail 'looked for cc, gcc and clang on PATH' 'looked for clang, cc and gcc on PATH'
  '';

  nativeBuildInputs = [
    cmake
    ninja
  ];
  cmakeFlags = [
    "-DGOOSE_VERSION=${finalAttrs.version}"
    "-DGOOSE_TCC_LIB_PATH=${placeholder "out"}/lib/goose/tcclib"
    "-DGOOSE_STDLIB_PATH=${placeholder "out"}/share/goose/stdlib"
  ];

  installPhase = ''
    runHook preInstall
    install -Dm755 goose "$out/bin/goose"
    mkdir -p "$out/lib/goose" "$out/share/goose"
    cp -r tcclib "$out/lib/goose/"
    cp -r ../stdlib "$out/share/goose/"
    runHook postInstall
  '';

  # The full upstream suite expects native packages absent from this build.
  doInstallCheck = stdenv.buildPlatform.canExecute stdenv.hostPlatform;
  installCheckPhase = ''
    runHook preInstallCheck
    samples="$(realpath ../samples)"
    export GOOSE_HOME="$TMPDIR/goose-home"
    (
      cd "$(mktemp -d)"
      cp "$samples/05_shapes.goose" .
      "$out/bin/goose" run 05_shapes.goose > jit.out
      diff -u "$samples/expected/shapes.out" jit.out
      "$out/bin/goose" build -o shapes 05_shapes.goose
      ./shapes > native.out
      diff -u "$samples/expected/shapes.out" native.out
    )
    runHook postInstallCheck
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
