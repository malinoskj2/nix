{
  lib,
  stdenv,
  fetchFromGitHub,
  fetchurl,
  autoPatchelfHook,
  makeWrapper,
  clang,
  llvmPackages,
}:
let
  inherit (lib.importJSON ./source.json) version sha256 packages;
  archives = {
    aarch64-linux = "linux-arm64";
    x86_64-linux = "linux-x86_64";
  };
  inherit (stdenv.hostPlatform) system;
  archive = archives.${system} or (throw "blood has no release for ${system}");
  cc = clang.override { inherit (llvmPackages) bintools; };
in
stdenv.mkDerivation (finalAttrs: {
  pname = "blood";
  inherit version;

  src = fetchurl {
    url = "https://github.com/anomalyco/blood/releases/download/v${version}/blood-${version}-${archive}.tar.gz";
    sha256 = sha256.${system};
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

  # Blood's own packages, such as pkg/toml, at this compiler's tag.
  passthru.packages = fetchFromGitHub {
    owner = "anomalyco";
    repo = "blood";
    tag = "v${version}";
    sparseCheckout = [ "pkg" ];
    hash = packages;
  };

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
    platforms = lib.attrNames archives;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    mainProgram = "blood";
  };
})
