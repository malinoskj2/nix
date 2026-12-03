{
  age,
  agent-vault,
  coreutils,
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
  cli = writeShellApplication {
    name = "secret";
    runtimeInputs = [
      age
      coreutils
      gnugrep
      jq
      sops
      systemd
      unlock
      util-linux
      yq-go
    ];
    text =
      builtins.replaceStrings [ "@jqLib@" "@agentVault@" ] [ "${jqLib}" (lib.getExe agent-vault) ]
        (builtins.readFile ./secret.sh);
  };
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
