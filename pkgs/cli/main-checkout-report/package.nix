{
  bash,
  coreutils,
  git,
  gnugrep,
  gnused,
  jq,
  runCommand,
  safe-git,
  writeShellApplication,
}:

writeShellApplication {
  name = "main-checkout-report";
  runtimeInputs = [
    coreutils
    gnugrep
    gnused
    jq
    safe-git
  ];
  text = builtins.readFile ./main-checkout-report.sh;
  passthru.tests.report =
    runCommand "main-checkout-report-tests"
      {
        nativeBuildInputs = [
          bash
          coreutils
          git
          gnugrep
          gnused
          jq
          safe-git
        ];
      }
      ''
        bash ${./test.sh} ${./main-checkout-report.sh} ${safe-git.plant}
        touch "$out"
      '';
  meta.description = "List Orca projects' main checkouts that are dirty or off their default branch";
}
