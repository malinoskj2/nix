{
  betterleaks,
  betterleaks-push-gate,
  blood-kit,
  broker-client,
  esbuild,
  fetchurl,
  gh,
  git,
  lib,
  nodejs-slim,
  runCommand,
  safe-git,
  stdenv,
  symlinkJoin,
  writeShellApplication,
}:
let
  runtimeFiles = lib.fileset.fileFilter (
    file:
    file.hasExt "ts"
    && !lib.hasSuffix ".test.ts" file.name
    && !lib.elem file.name [
      "fake-github.ts"
      "test-server.ts"
    ]
  ) ./.;
  runtimeSource =
    files:
    lib.fileset.toSource {
      root = ./.;
      fileset = lib.fileset.unions [
        ./package.json
        ./tsconfig.json
        files
      ];
    };
  programsSource = runtimeSource (lib.fileset.union ./manifests runtimeFiles);
  pushSource = runtimeSource (
    lib.fileset.union ./push/unix-socket.c (lib.fileset.intersection ./push runtimeFiles)
  );
  sources = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.fileFilter (
      file: file.hasExt "ts" || file.hasExt "json" || file.hasExt "c"
    ) ./.;
  };

  bundle = "esbuild --bundle --platform=node --format=esm --target=node24 --out-extension:.js=.mjs";

  programs = runCommand "agent-github-programs" { nativeBuildInputs = [ esbuild ]; } ''
    cd ${programsSource}
    ${bundle} broker.ts setup.ts --outdir="$out"
  '';

  pushPrograms =
    runCommand "agent-github-push-programs"
      {
        nativeBuildInputs = [
          esbuild
          stdenv.cc
        ];
      }
      ''
        cd ${pushSource}/push
        ${bundle} client.ts --outdir="$out"
        cc -shared -fPIC -I ${lib.getDev nodejs-slim}/include/node \
          unix-socket.c -o "$out/unix-socket.node"
      '';

  # graphql-js and GitHub's published schema, which only the tests load, at the lockfile's versions.
  graphqlModules =
    let
      locked = (lib.importJSON ./package-lock.json).packages;
      unpack =
        path:
        let
          tarball = fetchurl {
            url = locked.${path}.resolved;
            hash = locked.${path}.integrity;
          };
        in
        ''
          mkdir -p "$out/${path}"
          tar -xzf ${tarball} --strip-components=1 -C "$out/${path}"
        '';
    in
    runCommand "agent-github-graphql-modules" { } (
      lib.concatMapStrings unpack [
        "node_modules/graphql"
        "node_modules/@octokit/graphql-schema"
      ]
    );

  unsetNode = "unset NODE_OPTIONS NODE_PATH NODE_COMPILE_CACHE NODE_V8_COVERAGE NODE_CHANNEL_FD NODE_CHANNEL_SERIALIZATION_MODE NODE_REDIRECT_WARNINGS";

  broker = writeShellApplication {
    name = "agent-github-broker";
    runtimeInputs = [
      betterleaks
      git
    ];
    text = ''
      ${unsetNode} NODE_USE_ENV_PROXY
      export AGENT_GITHUB_BETTERLEAKS_CONFIG=${betterleaks-push-gate.config}
      exec ${lib.getExe nodejs-slim} --jitless --use-openssl-ca ${programs}/broker.mjs "$@"
    '';
  };

  pushClient = writeShellApplication {
    name = "ghbot-push";
    runtimeInputs = [ safe-git ];
    text = ''
      ${unsetNode}
      exec ${lib.getExe nodejs-slim} ${pushPrograms}/client.mjs "$@"
    '';
  };

  client = blood-kit.buildTool {
    pname = "ghbot";
    directory = ./ghbot;
    description = "Act on GitHub as an agent's own GitHub App through the host's GitHub broker";
    libraries = [ broker-client ];
    runtimeInputs = [
      gh
      git
      pushClient
    ];
  };

  setup = writeShellApplication {
    name = "agent-github-setup";
    text = ''
      ${unsetNode}
      exec ${lib.getExe nodejs-slim} --use-openssl-ca ${programs}/setup.mjs "$@"
    '';
  };
in
symlinkJoin {
  name = "agent-github";
  paths = [
    broker
    client
    setup
  ];
  passthru = {
    inherit client setup;
    tests.unit = client.tests.unit;
    tests.github =
      runCommand "agent-github-tests"
        {
          nativeBuildInputs = [
            betterleaks
            git
            nodejs-slim
          ];
        }
        ''
          cp -r ${sources} src
          chmod -R u+w src
          cd src
          ln -s ${graphqlModules}/node_modules node_modules
          export HOME=$TMPDIR
          export AGENT_GITHUB_TEST_CLIENT=${lib.getExe client}
          export AGENT_GITHUB_TEST_SETUP=${lib.getExe setup}
          export AGENT_GITHUB_TEST_PUSH=1
          export AGENT_GITHUB_BETTERLEAKS_CONFIG=${betterleaks-push-gate.config}
          node --test github.test.ts
          touch "$out"
        '';
    tests.push =
      runCommand "agent-github-push-tests"
        {
          nativeBuildInputs = [
            betterleaks
            esbuild
            git
            nodejs-slim
            pushClient
            stdenv.cc
          ];
          SAFE_GIT_PLANT = safe-git.plant;
        }
        ''
          grep -qF 'AGENT_GITHUB_BETTERLEAKS_CONFIG=${betterleaks-push-gate.config}' ${lib.getExe broker}
          mkdir bin
          cc ${sources}/push/mdwe-exec.c -o bin/mdwe-exec
          export PATH="$PWD/bin:$PATH"
          (cd ${sources}/push && ${bundle} test-server.ts --outdir="$NIX_BUILD_TOP/server")
          export HOME=$TMPDIR
          export AGENT_GITHUB_TEST_PUSH_SERVER=$NIX_BUILD_TOP/server/test-server.mjs
          export AGENT_GITHUB_BETTERLEAKS_CONFIG=${betterleaks-push-gate.config}
          node --test ${sources}/push/push.test.ts
          touch "$out"
        '';
  };
  meta = {
    description = "Per-bot GitHub App broker, its ghbot client and the owner's App setup helper";
    platforms = lib.platforms.linux;
    mainProgram = "ghbot";
  };
}
