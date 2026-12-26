{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
}:
stdenv.mkDerivation (finalAttrs: {
  pname = "zword";
  version = "0.2.5";

  src = fetchurl {
    url = "https://github.com/sai2fast/zword/releases/download/v${finalAttrs.version}/zword-v${finalAttrs.version}-x86_64-unknown-linux-gnu.tar.gz";
    hash = "sha256-YpqyEoVABBSiBsOM8JNsLubKzTvD9nNQx1tZkuciGMk=";
  };

  nativeBuildInputs = [ autoPatchelfHook ];
  buildInputs = [ stdenv.cc.cc.libgcc ];

  installPhase = ''
    runHook preInstall
    install -Dm755 -t $out/bin zword zword-mcp
    install -Dm644 -t $out/share/doc/zword LICENSE THIRD-PARTY-NOTICES.txt
    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    for bin in zword zword-mcp; do
      $out/bin/$bin --version | grep -F "$bin ${finalAttrs.version} "
    done
    runHook postInstallCheck
  '';

  meta = {
    description = "Binary analysis and decompilation CLI and MCP server";
    homepage = "https://github.com/sai2fast/zword";
    license = lib.licenses.asl20;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    platforms = [ "x86_64-linux" ];
    mainProgram = "zword";
  };
})
