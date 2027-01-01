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
  script = runCommand "dev-bin-broker-script" { nativeBuildInputs = [ esbuild ]; } ''
    cd ${source}
    esbuild main.ts --bundle --platform=node --target=node24 --format=esm --outfile="$out/main.mjs"
  '';
in
writeShellApplication {
  name = "dev-bin-broker";
  # flock by path, so the shadowing check sees the caller's PATH unchanged.
  runtimeEnv.DEV_BIN_FLOCK = lib.getExe' util-linux "flock";
  text = ''
    unset NODE_OPTIONS NODE_PATH NODE_COMPILE_CACHE NODE_V8_COVERAGE NODE_CHANNEL_FD NODE_CHANNEL_SERIALIZATION_MODE NODE_REDIRECT_WARNINGS
    exec ${lib.getExe nodejs-slim} ${script}/main.mjs "$@"
  '';
  passthru.tests.broker =
    runCommand "dev-bin-broker-tests"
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
        cp ${./broker.test.ts} broker.test.ts
        HOME=$TMPDIR node --test broker.test.ts
        touch "$out"
      '';
  meta = {
    description = "Install binaries into DEV_BIN for one sandbox, from its own worktree only";
    platforms = lib.platforms.linux;
  };
}
