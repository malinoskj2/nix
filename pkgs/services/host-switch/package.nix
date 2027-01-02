{
  bash,
  blood,
  blood-kit,
  coreutils,
  gawk,
  git,
  gnugrep,
  gnused,
  landing-kit,
  runCommand,
  util-linux,
  writeShellApplication,
}:

let
  # Stays apart from the Blood version, so that a fault in that one can't keep its own fix from landing.
  host-switch-bash = writeShellApplication {
    name = "host-switch-bash";
    runtimeInputs = [
      coreutils
      git
      util-linux
    ];
    text = builtins.readFile ./host-switch.sh;
    meta = {
      description = "The Bash version of host-switch, kept until the Blood one has proven itself";
      platforms = [ "x86_64-linux" ];
    };
  };

  # The tests build the client with its paths changed, so they take the sources.
  workspace = runCommand "host-switch-workspace" { } ''
    mkdir "$out"
    echo 'Workspace { members: ["*"] }' >"$out/workspace.blood"
    cp -r ${blood-kit} "$out/kit"
    cp -r ${landing-kit} "$out/landing"
    install -D ${./package.blood} "$out/host-switch/package.blood"
    cp -r ${./src} "$out/host-switch/src"
  '';
  protocol =
    name: inputs: workspace:
    runCommand name
      {
        nativeBuildInputs = [
          bash
          coreutils
          gawk
          git
          gnugrep
          gnused
          util-linux
        ]
        ++ inputs;
        env.BLOOD_OFFLINE = "1";
      }
      ''
        export BLOOD_CACHE_DIR="$NIX_BUILD_TOP/blood-cache"
        bash ${./.}/test.sh ${../nix-land/build-budget.sh} ${workspace}
        touch "$out"
      '';
in
(blood-kit.buildTool {
  pname = "host-switch";
  directory = ./.;
  description = "Ask home's host-switch service to build and activate one commit of main";
  libraries = [ landing-kit ];
  runtimeInputs = [
    coreutils
    git
    util-linux
  ];
  tests = _: {
    protocol = protocol "host-switch-tests" [ blood ] workspace;
    bash = protocol "host-switch-bash-tests" [ ] "";
  };
}).overrideAttrs
  (old: {
    passthru = old.passthru // {
      inherit workspace;
      bash = host-switch-bash;
    };
    meta = old.meta // {
      platforms = [ "x86_64-linux" ];
    };
  })
