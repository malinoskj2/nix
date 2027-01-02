{
  blood-kit,
  coreutils,
  git,
  gnupatch,
  gnutar,
  gzip,
  nodejs-slim,
  runCommand,
}:
blood-kit.buildTool {
  pname = "orca-patch-report";
  directory = ./.;
  description = "Report which orca-ade patches apply cleanly, moved or fail on an Orca release";
  runtimeInputs = [
    coreutils
    git
    gnupatch
    gnutar
    gzip
  ];
  tests = tool: {
    report =
      runCommand "orca-patch-report-tests"
        {
          nativeBuildInputs = [ nodejs-slim ];
          ORCA_PATCH_REPORT = "${tool}/bin/orca-patch-report";
        }
        ''
          node --test ${./test.mjs}
          touch "$out"
        '';
  };
}
