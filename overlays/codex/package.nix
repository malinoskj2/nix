{
  lib,
  stdenvNoCC,
  callPackage,
  fetchurl,
  installShellFiles,
  versionCheckHook,
}:
let
  version = "0.180.0";
  target = stdenvNoCC.hostPlatform.rust.rustcTargetSpec;
  hashes = {
    x86_64-linux = "sha256-LLi8w5KrfVoY52e71zUPvYjUma2iXWunuq8z3BC3DLI=";
    aarch64-linux = "sha256-u5b7aYlOAEcjPLEWojHLFASMSCRd06eMxBM5JeXFgNg=";
  };
  muslTarget = builtins.replaceStrings [ "-gnu" ] [ "-musl" ] target;
  src = fetchurl {
    url = "https://github.com/openai/codex/releases/download/rust-v${version}/codex-package-${muslTarget}.tar.gz";
    hash = hashes.${stdenvNoCC.hostPlatform.system};
  };
in
stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "codex";
  inherit version src;

  dontUnpack = true;
  # The voice runtime's manifest.json and runtime.json record the released files'
  # sha256 sums, so the package has to stay byte for byte as released.
  dontFixup = true;

  nativeBuildInputs = [ installShellFiles ];

  # Codex finds codex-package.json, codex-path and codex-resources next to the
  # bin/ that /proc/self/exe is in, so the package's layout is $out itself.
  installPhase = ''
    runHook preInstall
    install -d $out
    tar -xzf $src -C $out --no-same-owner
    grep -q '"version": "${version}"' $out/codex-package.json
    grep -q '"target": "${muslTarget}"' $out/codex-package.json
    installShellCompletion --cmd codex \
      --bash <($out/bin/codex completion bash) \
      --fish <($out/bin/codex completion fish) \
      --zsh <($out/bin/codex completion zsh)
    runHook postInstall
  '';

  doInstallCheck = true;
  nativeInstallCheckInputs = [ versionCheckHook ];

  passthru.tests.daemon = callPackage ./daemon-test.nix { codex = finalAttrs.finalPackage; };

  meta = {
    description = "Lightweight coding agent that runs in your terminal (OpenAI's prebuilt release)";
    homepage = "https://github.com/openai/codex";
    changelog = "https://github.com/openai/codex/releases/tag/rust-v${version}";
    license = lib.licenses.asl20;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    mainProgram = "codex";
    platforms = builtins.attrNames hashes;
  };
})
