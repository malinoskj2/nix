{
  buildNpmPackage,
  lib,
}:
buildNpmPackage (finalAttrs: {
  pname = "discord-context";
  version = "0.1.0";
  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./discord.js
      ./server.js
      ./package.json
      ./package-lock.json
    ];
  };
  npmDepsHash = "sha256-WKlpJbo40C7QvWGAm+LrLFSbtro4I1zqKZjH6VbOpA8=";
  dontNpmBuild = true;
  passthru.tests.unit = finalAttrs.finalPackage.overrideAttrs {
    doCheck = true;
    checkPhase = ''
      runHook preCheck
      cp ${./discord.test.js} discord.test.js
      cp ${./server.test.js} server.test.js
      npm test
      runHook postCheck
    '';
  };
  meta = {
    description = "Read-only Discord search MCP with server and channel exclusions";
    mainProgram = "discord-context";
    platforms = lib.platforms.linux;
  };
})
