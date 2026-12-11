{
  lib,
  stdenvNoCC,
  fetchurl,
  installShellFiles,
  versionCheckHook,
}:
let
  version = "0.177.3";
  target = stdenvNoCC.hostPlatform.rust.rustcTargetSpec;
  hashes = {
    x86_64-linux = {
      codex = "sha256-vZg/KgUlzvc2KH6G7Mx0G1GGclLuqJHswpZ61sg+GRo=";
      codex-code-mode-host = "sha256-86BtbLsJN5anuwXk/Vv0mDD09PfBrRNwvz1qGRMlEs4=";
    };
    aarch64-linux = {
      codex = "sha256-iNtZaVyM+WN66ayZeOA32WnRHB2GL34mhHr0SAN0YIA=";
      codex-code-mode-host = "sha256-LpCtrgotSMRSe7DWamzXz32Vl+xshBQXdzcAM80BTb4=";
    };
  };
  muslTarget = builtins.replaceStrings [ "-gnu" ] [ "-musl" ] target;
  fetchAsset =
    name:
    fetchurl {
      url = "https://github.com/openai/codex/releases/download/rust-v${version}/${name}-${muslTarget}.tar.gz";
      hash = hashes.${stdenvNoCC.hostPlatform.system}.${name};
    };
  codex = fetchAsset "codex";
  codeModeHost = fetchAsset "codex-code-mode-host";
in
stdenvNoCC.mkDerivation {
  pname = "codex";
  inherit version;

  dontUnpack = true;
  dontStrip = true;

  nativeBuildInputs = [ installShellFiles ];

  # Static musl executables: nothing to patch.
  installPhase = ''
    runHook preInstall
    install -d $out/bin
    tar -xzf ${codex} -O > $out/bin/codex
    tar -xzf ${codeModeHost} -O > $out/bin/codex-code-mode-host
    chmod 755 $out/bin/codex $out/bin/codex-code-mode-host
    installShellCompletion --cmd codex \
      --bash <($out/bin/codex completion bash) \
      --fish <($out/bin/codex completion fish) \
      --zsh <($out/bin/codex completion zsh)
    runHook postInstall
  '';

  doInstallCheck = true;
  nativeInstallCheckInputs = [ versionCheckHook ];

  meta = {
    description = "Lightweight coding agent that runs in your terminal (OpenAI's prebuilt release)";
    homepage = "https://github.com/openai/codex";
    changelog = "https://github.com/openai/codex/releases/tag/rust-v${version}";
    license = lib.licenses.asl20;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    mainProgram = "codex";
    platforms = builtins.attrNames hashes;
  };
}
