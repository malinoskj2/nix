{
  coreutils,
  git,
  gnupatch,
  gnutar,
  gzip,
  lib,
  nodejs_24,
  runCommand,
  writeShellApplication,
}:
let
  report = writeShellApplication {
    name = "orca-patch-report";
    runtimeInputs = [
      coreutils
      git
      gnupatch
      gnutar
      gzip
    ];
    text = ''
      exec ${lib.getExe nodejs_24} ${./orca-patch-report.ts} "$@"
    '';
  };
in
report.overrideAttrs (old: {
  passthru = (old.passthru or { }) // {
    tests.report = runCommand "orca-patch-report-tests" { } ''
      ORCA_PATCH_REPORT=${lib.getExe report} ${lib.getExe nodejs_24} --test ${./orca-patch-report.test.ts}
      touch "$out"
    '';
  };
  meta = (old.meta or { }) // {
    description = "Report which orca-ade patches apply cleanly, moved or fail on an Orca release";
  };
})
