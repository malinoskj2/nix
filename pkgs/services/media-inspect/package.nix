{
  esbuild,
  jq,
  lib,
  nodejs-slim,
  runCommand,
  writeShellApplication,
}:
let
  program = runCommand "media-inspect-program" { nativeBuildInputs = [ esbuild ]; } ''
    esbuild ${./collect.mts} --bundle --platform=node --format=esm --target=node24 --outfile="$out/collect.mjs"
  '';
  collector = writeShellApplication {
    name = "media-inspect-collect";
    text = ''
      unset NODE_OPTIONS NODE_PATH
      exec ${lib.getExe nodejs-slim} --jitless ${program}/collect.mjs "$@"
    '';
  };
in
writeShellApplication {
  name = "media-inspect";
  runtimeInputs = [ jq ];
  text = builtins.readFile ./client.sh;
  passthru = {
    inherit collector;
    tests.redaction =
      runCommand "media-inspect-tests"
        {
          nativeBuildInputs = [ nodejs-slim ];
          MEDIA_INSPECT_COLLECTOR = lib.getExe collector;
        }
        ''
          node --test ${./collect.test.mts}
          touch "$out"
        '';
  };
  meta.description = "Read container diagnostics published by the media host";
}
