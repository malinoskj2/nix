{
  lib,
  bash,
  blood-kit,
  broker-client,
  coreutils,
  esbuild,
  gnutar,
  gzip,
  nodejs-slim,
  python3,
  runCommand,
  stdenv,
  symlinkJoin,
  writeShellApplication,
}:
let
  sources =
    withTests:
    lib.fileset.toSource {
      root = ../.;
      fileset = lib.fileset.unions [
        ../agent-fal/protocol.ts
        ../agent-fal/unix-socket.ts
        ./package.json
        (lib.fileset.fileFilter (
          file:
          file.hasExt "ts"
          && (withTests || !(lib.hasSuffix ".test.ts" file.name || file.name == "fake-google.ts"))
        ) ./.)
      ];
    };

  unsetNode = "unset NODE_OPTIONS NODE_PATH NODE_COMPILE_CACHE NODE_V8_COVERAGE NODE_CHANNEL_FD NODE_CHANNEL_SERIALIZATION_MODE NODE_REDIRECT_WARNINGS";

  programs =
    runCommand "agent-colab-programs"
      {
        nativeBuildInputs = [
          esbuild
          stdenv.cc
        ];
      }
      ''
        esbuild ${sources false}/agent-colab/broker.ts --bundle --platform=node --format=esm --target=node24 \
          --out-extension:.js=.mjs --outdir="$out"
        cp ${./machine.py} "$out/machine.py"
        cc -shared -fPIC -I ${lib.getDev nodejs-slim}/include/node \
          ${../agent-github/push/unix-socket.c} -o "$out/unix-socket.node"
      '';

  server = writeShellApplication {
    name = "agent-colab-broker";
    text = ''
      ${unsetNode} NODE_USE_ENV_PROXY
      exec ${lib.getExe nodejs-slim} --jitless --use-openssl-ca ${programs}/broker.mjs "$@"
    '';
  };

  client = blood-kit.buildTool {
    pname = "colab-job";
    directory = ./.;
    description = "Run jobs on a rented Colab GPU machine through the host's Colab broker";
    libraries = [ broker-client ];
    runtimeInputs = [
      gnutar
      gzip
    ];
  };

  loginPython = python3.withPackages (ps: [ ps.secretstorage ]);

  # Runs in the desktop user's session, the only place that can open the keyring.
  login = writeShellApplication {
    name = "agent-colab-login";
    runtimeInputs = [ coreutils ];
    text = ''
      DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus
      export DBUS_SESSION_BUS_ADDRESS
      read_login() {
        if [[ -n ''${AGENT_COLAB_READ_LOGIN:-} ]]; then
          timeout -k 1 5 "$AGENT_COLAB_READ_LOGIN" "$1"
        else
          timeout -k 1 5 ${lib.getExe loginPython} -I ${./login.py} "$1"
        fi
      }
    ''
    + builtins.readFile ./login.sh;
  };
in
symlinkJoin {
  name = "agent-colab";
  paths = [
    server
    client
    login
  ];
  passthru = {
    inherit client login;
    tests.unit = client.tests.unit;
    tests.colab =
      runCommand "agent-colab-tests"
        {
          nativeBuildInputs = [
            bash
            nodejs-slim
            loginPython
          ];
        }
        ''
          export COLAB_TEST_CLIENT=${lib.getExe client} COLAB_TEST_BROKER=${programs}/broker.mjs COLAB_TEST_LOGIN=${lib.getExe login}
          cp -r --no-preserve=mode ${sources true} source
          cd source/agent-colab
          cp ${./login.py} login.py
          cp ${./test_login.py} test_login.py
          python3 -B -m unittest test_login
          HOME=$TMPDIR node --test --test-concurrency=4 '*.test.ts'
          touch "$out"
        '';
  };
  meta = {
    description = "Host broker that runs agents' jobs on one rented Colab GPU machine, and its client";
    platforms = lib.platforms.linux;
    mainProgram = "colab-job";
  };
}
