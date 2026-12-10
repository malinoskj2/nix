{
  basalt,
  gpu-scheduler,
  esbuild,
  lib,
  local-models,
  nodejs-slim_24,
  python3,
  runCommand,
  strata,
  strata-dsv41,
  symlinkJoin,
  unstable,
  util-linux,
  writeShellApplication,
}:
let
  runtimeSource = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      (lib.fileset.fileFilter (
        file:
        file.hasExt "ts" && !lib.hasSuffix ".test.ts" file.name && !lib.hasSuffix ".fixture.ts" file.name
      ) ./.)
      ../gpu-scheduler/linux.ts
      ../gpu-scheduler/supervise.ts
    ];
  };
  testSource = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.fileFilter (file: file.hasExt "ts") ./.;
  };
  runtime = runCommand "qwen-prompt-runtime" { nativeBuildInputs = [ esbuild ]; } ''
    mkdir -p "$out"
    esbuild ${runtimeSource}/qwen-prompt/main.ts --bundle --platform=node --target=node24 --format=esm --outfile="$out/main.mjs"
    ln -s ${gpu-scheduler.linux} "$out/linux.node"
  '';
  # This shared-model launcher targets home's RTX 5090. Avoid compiling
  # upstream's ten GPU architectures for a workstation-specific runtime.
  llama-cpp = (unstable.llama-cpp.override { cudaSupport = true; }).overrideAttrs (old: {
    cmakeFlags =
      builtins.filter (flag: !(lib.hasPrefix "-DCMAKE_CUDA_ARCHITECTURES" flag)) old.cmakeFlags
      ++ [ "-DCMAKE_CUDA_ARCHITECTURES=120" ];
  });
  llama-qwen4 = llama-cpp.overrideAttrs (old: {
    version = "1.1.1";
    src = unstable.fetchFromGitHub {
      owner = "ggml-org";
      repo = "llama.cpp";
      tag = "v1.1.1";
      hash = "sha256-TbaztJwADE4M3BsdAQ/tz44UuzHWDRU6uWZWInzjgLw=";
    };
    # The launcher uses llama-server's API. The embedded web UI is a separate build in 1.1.
    npmDeps = null;
    preConfigure = "";
    buildInputs = old.buildInputs ++ [ (lib.getDev unstable.cudaPackages.cuda_nvml_dev) ];
    nativeBuildInputs = builtins.filter (
      input: input != unstable.npmHooks.npmConfigHook && input != unstable.nodejs_latest
    ) old.nativeBuildInputs;
    cmakeFlags =
      builtins.filter (
        flag: !(lib.hasPrefix "-DLLAMA_BUILD_NUMBER" flag || lib.hasPrefix "-DLLAMA_BUILD_COMMIT" flag)
      ) old.cmakeFlags
      ++ [
        "-DLLAMA_BUILD_UI=OFF"
        "-DLLAMA_BUILD_COMMIT=1579b02"
      ];
  });
  # Strata's Qwen 4 engine is its engine compiled for the q4_lite geometry. Flash-Next stays on the
  # release its prepared pack records.
  strata-qwen4 = strata.overrideAttrs (old: {
    pname = "strata-qwen4";
    version = "0.2.28";
    src = unstable.fetchFromGitHub {
      owner = "Niko1221";
      repo = "Strata";
      rev = "e654c31512de7dce66cd767c210ffb28d8e26fb9";
      hash = "sha256-0X94bRnm2u/CIrDXGJoCuWJQqWCAlrHiUMyR97yHFgI=";
    };
    cmakeFlags = old.cmakeFlags ++ [ (lib.cmakeFeature "STRATA_GEOMETRY" "q4_lite") ];
  });
  # Strata's preparation tool for Flash-Next's pack; it reads GGUFs with its own reader, so nothing is fetched.
  strata-pack = writeShellApplication {
    name = "strata-pack";
    text = ''
      exec ${strata.python.interpreter} ${strata}/share/strata/terminal/tools/iq_pack.py "$@"
    '';
  };
  supervisor = command "qwen-supervise" "supervise" [ ] "";
  runtimeInputs = [
    supervisor
    basalt
    local-models
    unstable.llama-swap
    python3
    unstable.opencode
    llama-cpp
    strata
    strata-pack
  ];
  command =
    name: action: inputs: environment:
    writeShellApplication {
      inherit name;
      runtimeInputs = inputs;
      text = ''
        ${environment}
        exec ${lib.getExe nodejs-slim_24} ${runtime}/main.mjs ${action} "$@"
      '';
    };
  testCommands = symlinkJoin {
    name = "qwen-prompt-fixture-launchers";
    paths = [
      (command "qwen-prompt" "prompt" [ ] "")
      (command "qwen-opencode" "interactive" [ ] "")
      (command "qwen-guard" "guard" [ ] "")
      supervisor
      (command "opencode-local" "local" [ ] "")
    ];
  };
  qwen4Environment = ''
    export QWEN4_LLAMA_SERVER=${lib.getExe' llama-qwen4 "llama-server"}
    QWEN_BASALT_PACK_IDENTITY=$(<${basalt.packIdentity})
    export QWEN_BASALT_PACK_IDENTITY
  '';
in
symlinkJoin {
  name = "qwen-prompt";
  paths = [
    (command "qwen-prompt" "prompt" runtimeInputs qwen4Environment)
    (command "qwen-opencode" "interactive" runtimeInputs qwen4Environment)
  ];
  passthru.llama-qwen4 = llama-qwen4;
  passthru.strata-qwen4 = strata-qwen4;
  passthru.opencode = writeShellApplication {
    name = "opencode";
    text = ''
      ${qwen4Environment}
      export QWEN_LOCAL_TOOLS=${lib.makeBinPath (runtimeInputs ++ [ strata-dsv41 ])}
      export QWEN_LOCAL_OPENCODE=${lib.getExe unstable.opencode}
      exec ${lib.getExe nodejs-slim_24} ${runtime}/main.mjs local "$@"
    '';
  };
  passthru.fixtureLaunchers = testCommands;
  passthru.tests.launchers =
    runCommand "qwen-prompt-tests"
      {
        nativeBuildInputs = [
          unstable.llama-swap
          nodejs-slim_24
        ];
      }
      ''
        cp ${testSource}/*.ts .
        ln -s ${gpu-scheduler.linux} linux.node
        export QWEN_TEST_BIN=${testCommands}/bin
        export QWEN_TEST_OPENCODE=${lib.getExe unstable.opencode}
        export QWEN_TEST_SCRIPT=${lib.getExe' util-linux "script"}
        export QWEN_TEST_SCHEDULER_BIN=${gpu-scheduler}/bin
        node --test *.test.ts
        touch "$out"
      '';
  meta = {
    description = "Local Qwen through OpenCode: one-shot prompts and an idle-unloading interactive session";
    platforms = [ "x86_64-linux" ];
  };
}
