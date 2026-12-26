{
  coreutils,
  gawk,
  lib,
  makeWrapper,
  shellcheck,
  stdenvNoCC,
  util-linux,
}:
let
  runtimeInputs = [
    coreutils
    gawk
    util-linux
  ];
in
stdenvNoCC.mkDerivation {
  pname = "amd-co";
  version = "1.0";
  src = ./.;
  nativeBuildInputs = [ makeWrapper ];
  nativeCheckInputs = runtimeInputs ++ [ shellcheck ];
  doCheck = true;
  checkPhase = ''
    runHook preCheck
    shellcheck *.sh
    bash test.sh
    runHook postCheck
  '';
  installPhase = ''
    runHook preInstall
    install -Dm755 amd-co.sh "$out/bin/amd-co"
    patchShebangs "$out/bin/amd-co"
    wrapProgram "$out/bin/amd-co" --set PATH ${lib.makeBinPath runtimeInputs}
    runHook postInstall
  '';
  meta = {
    description = "Manage runtime Curve Optimizer offsets on the Ryzen 9 9950X3D";
    mainProgram = "amd-co";
    platforms = [ "x86_64-linux" ];
  };
}
