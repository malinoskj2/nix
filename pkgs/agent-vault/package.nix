{
  age,
  chromium,
  esbuild,
  lib,
  nodejs-slim_24,
  playwright-driver,
  sops,
  stdenvNoCC,
  makeWrapper,
  xauth,
  x11vnc,
  xdpyinfo,
  xvfb,
  zbar,
}:
stdenvNoCC.mkDerivation {
  pname = "agent-vault";
  version = "1";
  outputs = [
    "out"
    "broker"
    "browser"
  ];
  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.fileFilter (file: file.hasExt "mts") ./.;
  };
  nativeBuildInputs = [
    esbuild
    makeWrapper
  ];
  buildPhase = ''
    runHook preBuild
    esbuild client.mts broker.mts browser.mts --bundle --platform=node \
      --format=esm --outdir=build --out-extension:.js=.mjs --external:playwright-core
    runHook postBuild
  '';
  installPhase = ''
    runHook preInstall
    mkdir -p "$out/libexec" "$broker/libexec" "$browser/libexec"
    cp build/client.mjs "$out/libexec/"
    cp build/broker.mjs "$broker/libexec/"
    cp build/browser.mjs "$browser/libexec/"
    mkdir "$browser/libexec/node_modules"
    ln -s ${playwright-driver} "$browser/libexec/node_modules/playwright-core"
    makeWrapper ${lib.getExe nodejs-slim_24} "$out/bin/agent-vault" \
      --add-flags "$out/libexec/client.mjs"
    makeWrapper ${lib.getExe nodejs-slim_24} "$broker/bin/agent-vault-broker" \
      --prefix PATH : ${
        lib.makeBinPath [
          age
          sops
        ]
      } \
      --add-flags "--jitless $broker/libexec/broker.mjs"
    makeWrapper ${lib.getExe nodejs-slim_24} "$browser/bin/agent-vault-browser" \
      --prefix PATH : ${
        lib.makeBinPath [
          xauth
          x11vnc
          xdpyinfo
          xvfb
          zbar
        ]
      } \
      --set AGENT_VAULT_CHROMIUM ${lib.getExe chromium} \
      --add-flags "$browser/libexec/browser.mjs"
    runHook postInstall
  '';
  meta.mainProgram = "agent-vault";
}
