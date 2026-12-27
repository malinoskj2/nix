{
  buildNpmPackage,
  expected,
  lib,
  makeWrapper,
  nodejs_24,
}:
buildNpmPackage (finalAttrs: {
  pname = "gpu-undervolt";
  version = "1.0.0";
  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./arguments.ts
      ./cli.ts
      ./device.ts
      ./expected.ts
      ./main.ts
      ./nvidia.ts
      ./runtime.ts
      ./undervolt.ts
      ./package.json
      ./package-lock.json
      ./tsconfig.json
    ];
  };
  nodejs = nodejs_24;
  npmDepsHash = "sha256-gmQVGCF4gBPSnqGQ41Leeekxfm9UqfTtL4dHMGR8RBU=";
  dontNpmBuild = true;
  nativeBuildInputs = [ makeWrapper ];

  passthru.tests.unit = finalAttrs.finalPackage.overrideAttrs {
    doCheck = true;
    checkPhase = ''
      runHook preCheck
      cp -r ${./test} test
      npm run typecheck
      npm test
      runHook postCheck
    '';
  };

  installPhase = ''
    runHook preInstall
    app="$out/lib/gpu-undervolt"
    mkdir -p "$app/node_modules" "$out/bin"
    cp *.ts package.json "$app/"
    cp -R node_modules/{@koromix,koffi,zod} "$app/node_modules/"
    substituteInPlace "$app/main.ts" --replace-fail 'const expected: string | undefined = undefined;' \
      'const expected: string | undefined = "${expected}";'
    makeWrapper ${lib.getExe nodejs_24} "$out/bin/gpu-undervolt" --add-flags "$app/main.ts"
    runHook postInstall
  '';

  meta = {
    description = "Read, verify or reset the home RTX 5090 undervolt";
    mainProgram = "gpu-undervolt";
    platforms = lib.platforms.linux;
  };
})
