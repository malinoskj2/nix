{
  age,
  agent-vault,
  coreutils,
  findutils,
  gnugrep,
  jq,
  lib,
  libxcrypt,
  linkFarm,
  makeBinaryWrapper,
  nodejs-slim_24,
  openssl,
  runCommand,
  stdenv,
  sops,
  symlinkJoin,
  systemd,
  util-linux,
  writeShellApplication,
  yq-go,
}:

let
  jqLib = linkFarm "secret-jq" [
    {
      name = "app-env.jq";
      path = ./app-env.jq;
    }
  ];
  unlock = stdenv.mkDerivation {
    pname = "secret-unlock";
    version = "1";
    src = lib.fileset.toSource {
      root = ./.;
      fileset = lib.fileset.unions [
        ./secret-unlock.mts
        ./secret-unlock-crypto.mts
        ./secret-unlock-files.mts
        ./secret-unlock-launch.c
        ./secret-unlock-linux.c
        ./secret-unlock-linux.mts
      ];
    };
    nativeBuildInputs = [ makeBinaryWrapper ];
    buildInputs = [
      libxcrypt
      nodejs-slim_24.dev
    ];
    buildPhase = ''
      runHook preBuild
      $CC -shared -fPIC -Wall -Wextra -Werror -I${nodejs-slim_24.dev}/include/node \
        -o secret-unlock-linux.node secret-unlock-linux.c -ldl
      $CC -Wall -Wextra -Werror -DSECRET_UNLOCK_NODE_WRAPPER="\"$out/libexec/secret-unlock-node\"" \
        -o secret-unlock secret-unlock-launch.c
      runHook postBuild
    '';
    installPhase = ''
      runHook preInstall
      mkdir -p "$out/bin" "$out/libexec"
      cp ./*.mts secret-unlock-linux.node "$out/libexec/"
      install -m755 secret-unlock "$out/bin/secret-unlock"
      makeBinaryWrapper ${lib.getExe nodejs-slim_24} "$out/libexec/secret-unlock-node" \
        --unset NODE_OPTIONS --unset NODE_PATH --unset NODE_DEBUG --unset NODE_DEBUG_NATIVE \
        --unset NODE_COMPILE_CACHE --unset NODE_REDIRECT_WARNINGS --unset NODE_V8_COVERAGE \
        --unset OPENSSL_CONF --unset OPENSSL_MODULES \
        --add-flags "--no-memory-reducer $out/libexec/secret-unlock.mts"
      runHook postInstall
    '';
  };
  unlockFixture = unlock.overrideAttrs {
    pname = "secret-unlock-fixture";
    env.NIX_CFLAGS_COMPILE = "-DSECRET_UNLOCK_FIXTURE";
  };
  unlockTest =
    runCommand "secret-unlock-test"
      {
        nativeBuildInputs = [
          coreutils
          openssl
          util-linux
        ];
      }
      ''
        export SECRET_UNLOCK_TEST_LIBCRYPT=${libxcrypt}/lib/libcrypt.so.2
        ${lib.getExe nodejs-slim_24} ${./secret-unlock.test.mts} \
          ${unlockFixture}/bin/secret-unlock
        touch "$out"
      '';
  mkCli =
    extraInputs:
    writeShellApplication {
      name = "secret";
      runtimeInputs = [
        age
        coreutils
        findutils
        gnugrep
        jq
        sops
        util-linux
        yq-go
      ]
      ++ extraInputs;
      text =
        builtins.replaceStrings [ "@jqLib@" "@agentVault@" ] [ "${jqLib}" (lib.getExe agent-vault) ]
          (builtins.readFile ./secret.sh);
    };
  cli = mkCli [
    systemd
    unlock
  ];
  # systemctl, journalctl and secret-unlock act on the host, so the test stands in for them.
  stubs = runCommand "secret-test-stubs" { } ''
    mkdir -p "$out/bin"
    printf '#!/bin/sh\nexit 0\n' >"$out/bin/systemctl"
    printf '#!/bin/sh\nexit 0\n' >"$out/bin/journalctl"
    cat >"$out/bin/secret-unlock" <<'EOF'
    #!/bin/sh
    case $1 in
      lock) rm -f "$SECRET_TEST_KEY" ;;
      unlock) cp "$SECRET_TEST_KEY.saved" "$SECRET_TEST_KEY" ;;
    esac
    EOF
    chmod +x "$out/bin/"*
  '';
  agentsTest =
    runCommand "secret-agents-test"
      {
        nativeBuildInputs = [ age ];
      }
      ''
        export HOME=$TMPDIR
        ${lib.getExe nodejs-slim_24} ${./secret-agents.test.mts} ${mkCli [ stubs ]}/bin/secret
        touch "$out"
      '';
in
symlinkJoin {
  name = "secret";
  paths = [
    cli
    unlock
  ];
  passthru = {
    inherit jqLib;
    tests.unlock = unlockTest;
    tests.agents = agentsTest;
  };
  meta = {
    description = "Manage the host's sops-encrypted secrets";
    mainProgram = "secret";
    platforms = [
      "x86_64-linux"
      "aarch64-linux"
    ];
  };
}
