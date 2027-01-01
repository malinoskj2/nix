{
  bash,
  blood-kit,
  coreutils,
  git,
  gnutar,
  nodejs_24,
  orca-json,
  rsync,
  runCommand,
  safe-git,
  zstd,
}:

let
  runtimeInputs = [
    coreutils
    gnutar
    orca-json
    rsync
    safe-git
    zstd
  ];
  tmp-sweep = blood-kit.buildTool {
    pname = "tmp-sweep";
    directory = ./.;
    description = "Delete stale caches and archive idle files from checkouts' .tmp directories";
    inherit runtimeInputs;
  };
in
tmp-sweep.overrideAttrs (old: {
  passthru.tests = old.passthru.tests // {
    # The unwrapped program, so the tests can put their own safe-git first on PATH.
    sweep =
      runCommand "tmp-sweep-tests"
        {
          nativeBuildInputs = runtimeInputs ++ [
            bash
            git
            nodejs_24
          ];
          SAFE_GIT_PLANT = safe-git.plant;
        }
        ''
          node ${./test.ts} ${tmp-sweep}/bin/.tmp-sweep-wrapped
          touch "$out"
        '';
  };
})
