{
  bash,
  blood-kit,
  coreutils,
  git,
  runCommand,
}:

let
  git-repo-guard = blood-kit.buildTool {
    pname = "git-repo-guard";
    directory = ./.;
    description = "Refuse a Git repository whose config or hooks would run programs";
    runtimeInputs = [ git ];
  };
in
git-repo-guard.overrideAttrs (old: {
  passthru.tests = old.passthru.tests // {
    guard =
      runCommand "git-repo-guard-tests"
        {
          nativeBuildInputs = [
            bash
            coreutils
            git
            git-repo-guard
          ];
        }
        ''
          export HOME=$PWD
          bash ${./test.sh} ${git-repo-guard}/bin/.git-repo-guard-wrapped
          touch "$out"
        '';
  };
})
