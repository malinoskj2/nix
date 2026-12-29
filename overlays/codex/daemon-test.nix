{
  lib,
  runCommand,
  nodejs-slim,
  procps,
  codex,
  releaseHashes ? true,
}:
runCommand "codex-${codex.version}-daemon-test"
  {
    nativeBuildInputs = [
      nodejs-slim
      procps
    ];
  }
  ''
    node ${./daemon.test.ts} ${lib.optionalString releaseHashes "--release-hashes"} \
      ${lib.getExe codex} ${codex.version} "$PWD/codex-home"
    touch "$out"
  ''
