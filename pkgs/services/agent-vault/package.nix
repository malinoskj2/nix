{
  age,
  blood-kit,
  broker-client,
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

  services = stdenvNoCC.mkDerivation (finalAttrs: {
    pname = "agent-vault-services";
    version = "1";
    outputs = [
      "out"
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
      esbuild broker.mts browser.mts --bundle --platform=node \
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
      mkdir -p "$out/libexec" "$browser/libexec"
      cp build/broker.mjs "$out/libexec/"
      cp build/browser.mjs "$browser/libexec/"
      mkdir "$browser/libexec/node_modules"
      ln -s ${playwright-driver} "$browser/libexec/node_modules/playwright-core"
      makeWrapper ${lib.getExe nodejs-slim_24} "$out/bin/agent-vault-broker" \
        --prefix PATH : ${
          lib.makeBinPath [
            age
            sops
          ]
        } \
        --add-flags "--jitless $out/libexec/broker.mjs"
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
    meta.mainProgram = "agent-vault-broker";
  });

  client = blood-kit.buildTool {
    pname = "agent-vault";
    directory = ./.;
    description = "Create and use a bot's website accounts through the host's vault broker";
    libraries = [ broker-client ];
  };
in
client.overrideAttrs (old: {
  passthru = old.passthru // {
    broker = services.out;
    inherit (services) browser;
    tests = old.passthru.tests // {
      services = services.tests.unit;
    };
  };
})
