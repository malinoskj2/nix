{
  lib,
  esbuild,
  nodejs-slim_24,
  runCommand,
  writeShellScriptBin,
}:
let
  source = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./main.ts
      ./observe.ts
      ./notify.ts
      ./watch.ts
      ./watch.test.ts
      ./fixtures
      ./package.json
    ];
  };
  runtime = runCommand "gpu-watch-runtime" { nativeBuildInputs = [ esbuild ]; } ''
    mkdir -p "$out"
    esbuild ${source}/main.ts --bundle --format=esm --platform=node --target=node24 --outfile="$out/main.mjs"
  '';
in
(writeShellScriptBin "gpu-watch" ''
  export PATH="$PATH:/run/opengl-driver/bin"
  exec ${lib.getExe nodejs-slim_24} ${runtime}/main.mjs "$@"
'').overrideAttrs
  (_: {
    passthru.tests.watch = runCommand "gpu-watch-tests" { nativeBuildInputs = [ nodejs-slim_24 ]; } ''
      cp -r ${source}/* .
      node --test *.test.ts
      touch "$out"
    '';
  })
