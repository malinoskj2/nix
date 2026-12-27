{
  age,
  chromium,
  esbuild,
  fetchurl,
  lib,
  nodejs-slim_24,
  playwright-driver,
  sops,
  stdenvNoCC,
  makeWrapper,
  typescript,
  xauth,
  x11vnc,
  xdpyinfo,
  xvfb,
  zbar,
}:
let
  nodeTypes = fetchurl {
    url = "https://registry.npmjs.org/@types/node/-/node-24.10.11.tgz";
    hash = "sha512-/Af7O8r1frCVgOz0I62jWUtMohJ0/ZQU/ZoketltOJPZpnb17yoNc9BSoVuV9qlaIXJiPNOpsfq4ByFajSArNQ==";
  };
  undiciTypes = fetchurl {
    url = "https://registry.npmjs.org/undici-types/-/undici-types-7.16.0.tgz";
    hash = "sha512-Zz+aZWSj8LE6zoxD+xrjh4VfkIG8Ya6LvYkZqtUQGJPZjYl53ypCaUwWqo7eI0x66KBGeRo+mlBEkMSeSZ38Nw==";
  };
in
stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "agent-vault";
  version = "1";
  outputs = [
    "out"
    "broker"
    "browser"
  ];
  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.fileFilter (
      file: file.hasExt "mts" && !lib.hasSuffix ".test.mts" file.name
    ) ./.;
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
  passthru.tests.unit = finalAttrs.finalPackage.overrideAttrs {
    doCheck = true;
    checkPhase = ''
      runHook preCheck
      cp ${./browser-sessions.test.mts} browser-sessions.test.mts
      cp ${./totp-code.test.mts} totp-code.test.mts
      cp ${./tsconfig.json} tsconfig.json
      mkdir -p node_modules/@types/node node_modules/undici-types
      tar -xzf ${nodeTypes} -C node_modules/@types/node --strip-components=1
      tar -xzf ${undiciTypes} -C node_modules/undici-types --strip-components=1
      ln -s ${playwright-driver} node_modules/playwright-core
      ${typescript}/bin/tsc -p tsconfig.json
      ${lib.getExe nodejs-slim_24} --test browser-sessions.test.mts totp-code.test.mts
      runHook postCheck
    '';
  };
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
})
