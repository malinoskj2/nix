{
  gate,
  gateNoLfs,
  git,
  git-lfs,
  lib,
  runCommand,
}:
runCommand "betterleaks-allowlist-tests"
  {
    nativeBuildInputs = [
      gate
      git
      git-lfs
    ];
    env.GATE_NO_LFS = lib.getExe gateNoLfs;
  }
  ''
    bash ${./allowlist-test.sh}
    touch "$out"
  ''
