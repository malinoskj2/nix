{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  makeWrapper,
  clang,
  llvmPackages,
}:
let
  inherit (lib.importJSON ./source.json) version sha256;
  cc = clang.override { inherit (llvmPackages) bintools; };
in
stdenv.mkDerivation (finalAttrs: {
  pname = "blood";
  inherit version;

  src = fetchurl {
    url = "https://github.com/anomalyco/blood/releases/download/v${version}/blood-${version}-linux-x86_64.tar.gz";
    inherit sha256;
  };
  sourceRoot = ".";

  nativeBuildInputs = [
    autoPatchelfHook
    makeWrapper
  ];

  dontStrip = true;

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/libexec/blood"
    cp -r blood blood-dev std-store share "$out/libexec/blood/"
    install -Dm644 -t "$out/share/licenses/blood" LICENSE THIRD-PARTY-NOTICES.md UNICODE-LICENSE.txt
    makeWrapper "$out/libexec/blood/blood" "$out/bin/blood" \
      --set-default BLOOD_CC ${lib.getExe cc} \
      --set-default BLOOD_WASM_LD ${lib.getExe' llvmPackages.lld "wasm-ld"} \
      --set-default BLOOD_TOOLCHAIN_AUTO 0
    runHook postInstall
  '';

  passthru.tests.program = stdenv.mkDerivation {
    name = "blood-program-test";
    src = ./test;
    nativeBuildInputs = [ finalAttrs.finalPackage ];
    env.BLOOD_OFFLINE = "1";
    buildPhase = ''
      export BLOOD_CACHE_DIR="$NIX_BUILD_TOP/blood-cache"
      blood build greeter.main -o greeter
    '';
    doCheck = true;
    checkPhase = ''
      blood test | tee test.log
      grep -F 'passed=1 failed=0' test.log
    '';
    installPhase = ''
      install -Dm755 greeter "$out/bin/greeter"
    '';
    doInstallCheck = true;
    installCheckPhase = ''
      [ "$("$out/bin/greeter")" = 'hello from blood' ]
    '';
  };

  meta = {
    description = "Compiler and tooling for the Blood programming language";
    homepage = "https://blood-lang.org";
    license = lib.licenses.mit;
    platforms = [ "x86_64-linux" ];
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    mainProgram = "blood";
  };
})
