{
  coreutils,
  esbuild,
  git,
  lib,
  nodejs-slim,
  runCommand,
  util-linux,
  writeShellApplication,
}:
let
  source = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.fileFilter (
      file: file.hasExt "ts" && !lib.hasSuffix ".test.ts" file.name
    ) ./.;
  };
  script = runCommand "dev-bin-script" { nativeBuildInputs = [ esbuild ]; } ''
    cd ${source}
    esbuild dev-bin.ts --bundle --platform=node --target=node24 --format=esm --outfile="$out/dev-bin.mjs"
  '';
in
writeShellApplication {
  name = "dev-bin";
  # flock by path, so the shadowing check sees the caller's PATH unchanged.
  runtimeEnv.DEV_BIN_FLOCK = lib.getExe' util-linux "flock";
  text = ''
    unset NODE_OPTIONS NODE_PATH NODE_COMPILE_CACHE NODE_V8_COVERAGE NODE_CHANNEL_FD NODE_CHANNEL_SERIALIZATION_MODE NODE_REDIRECT_WARNINGS
    exec ${lib.getExe nodejs-slim} ${script}/dev-bin.mjs "$@"
  '';
  passthru.tests.install =
    runCommand "dev-bin-tests"
      {
        nativeBuildInputs = [
          coreutils
          git
          nodejs-slim
          util-linux
        ];
      }
      ''
        cp ${source}/*.ts .
        cp ${./dev-bin.test.ts} dev-bin.test.ts
        HOME=$TMPDIR node --test dev-bin.test.ts
        touch "$out"
      '';
  meta = {
    description = "Install agent-built binaries into DEV_BIN as dev-<name>, one copy each, with provenance";
    platforms = lib.platforms.linux;
  };
}
