{
  buildNpmPackage,
  lib,
  makeBinaryWrapper,
  nodejs_24,
}:
buildNpmPackage {
  pname = "venice-e2ee";
  version = "1.0.0";
  nodejs = nodejs_24;

  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      (lib.fileset.fileFilter (file: file.hasExt "ts") ./.)
      ./package.json
      ./package-lock.json
    ];
  };
  npmDepsHash = "sha256-fJGyhzSObHeJgNjOHwqRkCLF5ySUhSlaHSZ6n4Mg4yU=";

  nativeBuildInputs = [ makeBinaryWrapper ];
  dontNpmBuild = true;

  doCheck = true;
  checkPhase = ''
    runHook preCheck
    node --test venice-e2ee.test.ts
    runHook postCheck
  '';

  # Node refuses to strip types under node_modules, where the default install puts the package.
  installPhase = ''
    runHook preInstall
    rm venice-e2ee.test.ts
    mkdir -p "$out/lib/venice-e2ee"
    cp -r ./*.ts package.json node_modules "$out/lib/venice-e2ee"
    makeWrapper ${lib.getExe nodejs_24} "$out/bin/venice-e2ee" \
      --set NODE_USE_ENV_PROXY 1 \
      --add-flags "$out/lib/venice-e2ee/main.ts"
    runHook postInstall
  '';

  meta = {
    description = "Loopback proxy that verifies Venice's enclaves and encrypts chats to them end to end";
    mainProgram = "venice-e2ee";
  };
}
