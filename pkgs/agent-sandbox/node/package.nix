{
  bash,
  bzip2,
  buildNpmPackage,
  lib,
  nodejs,
  socat,
  unzip,
  util-linux,
  xz,
  zip,
}:
buildNpmPackage (finalAttrs: {
  pname = "agent-sandbox-node";
  version = "0.1.0";
  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./linux-bindings.c
      ./package.json
      ./package-lock.json
      ./src
      ./tsconfig.json
    ];
  };
  outputs = [
    "out"
    "client"
  ];
  npmDepsHash = "sha256-bKtBp4SdSi3tD99Yp88xXqhAPJroHNCMkdwThPrN1yU=";
  inherit nodejs;
  postBuild = ''
    $CC -shared -fPIC -O2 -Wall -Wextra -Werror \
      -I ${nodejs}/include/node linux-bindings.c -o dist/linux-bindings.node
  '';
  passthru.tests.unit = finalAttrs.finalPackage.overrideAttrs {
    doCheck = true;
    nativeCheckInputs = [
      bzip2
      socat
      unzip
      util-linux
      xz
      zip
    ];
    checkPhase = ''
      runHook preCheck
      cp -r ${./test} test
      export UNREAL_BASH=${lib.getExe bash}
      export SANDBOX_SHELL_SOURCE=${
        lib.fileset.toSource {
          root = ../.;
          fileset = lib.fileset.fileFilter (file: file.hasExt "sh") ../.;
        }
      }
      npm test
      runHook postCheck
    '';
    doInstallCheck = true;
    installCheckPhase = ''
      runHook preInstallCheck
      node -- "$out/lib/agent-sandbox/dist/runner.js" --help
      node -- "$out/lib/agent-sandbox/dist/orca-relay.js" --help
      node -- "$out/lib/agent-sandbox/dist/unreal-sandbox.js" --help
      node -- "$client/lib/agent-sandbox/runner-client.js" compose --env-file fixture-missing.env --help
      if node -- "$out/lib/agent-sandbox/dist/hook-proxy.js" 2> usage; then
        exit 1
      fi
      grep -q '^usage: hook-proxy' usage
      runHook postInstallCheck
    '';
  };
  installPhase = ''
    runHook preInstall
    npm prune --offline --omit=dev
    mkdir -p "$out/lib/agent-sandbox"
    cp -r dist node_modules package.json "$out/lib/agent-sandbox/"
    mkdir -p "$client/lib/agent-sandbox"
    cp dist/runner-client.js dist/json-object.js dist/physical-path.js "$client/lib/agent-sandbox/"
    printf '%s\n' '{"type":"module"}' > "$client/lib/agent-sandbox/package.json"
    runHook postInstall
  '';
})
