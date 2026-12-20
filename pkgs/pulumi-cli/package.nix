{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  makeWrapper,
  installShellFiles,
}:

# The Pulumi CLI release House in the Rain's deploy workflow pins (.github/actions/pulumi), from
# the same tarball and SHA-256 digest.
stdenv.mkDerivation (finalAttrs: {
  pname = "pulumi-cli";
  version = "3.280.0";

  src = fetchurl {
    url = "https://github.com/pulumi/pulumi/releases/download/v${finalAttrs.version}/pulumi-v${finalAttrs.version}-linux-x64.tar.gz";
    hash = "sha256-+WTKf5Obapke1pcI+GNbhzvOve9bDk0B9/z1CofYlkI=";
  };

  nativeBuildInputs = [
    autoPatchelfHook
    installShellFiles
    makeWrapper
  ];
  buildInputs = [ stdenv.cc.cc.libgcc ];

  installPhase = ''
    runHook preInstall
    install -D -t $out/bin *
    wrapProgram $out/bin/pulumi \
      --set-default PULUMI_SKIP_UPDATE_CHECK true \
      --set LD_LIBRARY_PATH "${lib.getLib stdenv.cc.cc}/lib"
    installShellCompletion --cmd pulumi \
      --bash <($out/bin/pulumi completion bash) \
      --fish <($out/bin/pulumi completion fish) \
      --zsh <($out/bin/pulumi completion zsh)
    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    test "$($out/bin/pulumi version)" = v${finalAttrs.version}
    runHook postInstallCheck
  '';

  meta = {
    description = "Pulumi CLI at the release House in the Rain's deploy workflow pins";
    homepage = "https://www.pulumi.com/";
    license = lib.licenses.asl20;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    platforms = [ "x86_64-linux" ];
    mainProgram = "pulumi";
  };
})
