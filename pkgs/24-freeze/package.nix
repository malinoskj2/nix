{
  bash,
  coreutils,
  writeShellApplication,
}:
writeShellApplication {
  name = "24-freeze";
  runtimeInputs = [
    bash
    coreutils
  ];
  runtimeEnv.FROZEN_RUNNER = "${./run.sh}";
  text = builtins.readFile ./freeze.sh;
}
