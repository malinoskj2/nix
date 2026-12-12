{
  buildNpmPackage,
  lib,
  nodejs_24,
  zip,
}:
let
  inherit (lib.importJSON ./package.json) version;
in
buildNpmPackage {
  pname = "discord-sentiment-shield";
  inherit version;
  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./package-lock.json
      ./package.json
      ./scripts
      ./src
      ./static
      ./test
      ./tsconfig.json
      ./vendor
    ];
  };
  nodejs = nodejs_24;
  npmDepsHash = "sha256-fwU3wXGSeeRySNKLD8mr5D2Ev8DJ/m9HXLoI6RcqtEc=";
  nativeBuildInputs = [ zip ];
  doCheck = true;
  checkPhase = ''
    runHook preCheck
    npm test
    runHook postCheck
  '';
  installPhase = ''
    runHook preInstall
    mkdir -p $out/share/discord-sentiment-shield
    cp -r dist $out/share/discord-sentiment-shield/extension
    (cd dist && zip -qrX $out/share/discord-sentiment-shield/discord-sentiment-shield.xpi .)
    runHook postInstall
  '';
  passthru = {
    addonId = (lib.importJSON ./static/manifest.json).browser_specific_settings.gecko.id;
    extensionDir = "share/discord-sentiment-shield/extension";
  };
  meta = {
    description = "Firefox extension that blurs or blocks negative Discord messages from chosen users, scored locally";
    license = lib.licenses.mit;
    platforms = lib.platforms.all;
  };
}
