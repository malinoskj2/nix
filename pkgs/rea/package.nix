{
  apktool,
  autoPatchelfHook,
  binwalk,
  chromium,
  fetchurl,
  ilspycmd,
  lib,
  makeBinaryWrapper,
  nodejs_24,
  python3,
  stdenv,
  unstable,
  util-linux,
  wabt,
  wireshark-cli,
}:
let
  # REA's Ghidra bridge needs Ghidra 12.2 or newer, which the release doesn't have yet.
  inherit (unstable) ghidra openjdk25;
  pwntoolsPython = python3.withPackages (ps: [ ps.pwntools ]);
  prlimit = lib.getExe' util-linux "prlimit";

  npm =
    name: version: hash:
    fetchurl {
      url = "https://registry.npmjs.org/${name}/-/${baseNameOf name}-${version}.tgz";
      inherit hash;
    };
  # The registry tarball leaves out its optional Frida bindings, whose install script downloads
  # Frida's prebuilt addon. Versions and hashes follow the tarball's npm-shrinkwrap.json.
  fridaModules = {
    frida =
      npm "frida" "17.23.2"
        "sha512-gRCmmTUFdEILyHRN1b66erRoXafwsfWTqXyoBBqkSCFX0Ue7Jhvs/KhA3JO0XrgITNlPd91QAGsFvWzh0mhVgg==";
    bindings =
      npm "bindings" "1.5.0"
        "sha512-p2q/t/mhvuOj/UeLlV6566GD/guowlr0hHxClI0W9m7MWYkL1F0hLo+0Aexs9HSPCtR1SXQ0TD3MMKrXZajbiQ==";
    file-uri-to-path =
      npm "file-uri-to-path" "1.0.0"
        "sha512-0Zt+s3L7Vf1biwWZ29aARiVYLx7iMGnEUl9x33fbB/j3jR81u/O2LbqK+Bm1CDSNDKVtJ/YjwY7TUd5SkeLQLw==";
    minimatch =
      npm "minimatch" "10.2.5"
        "sha512-MULkVLfKGYDFYejP07QOurDLLQpcjk7Fw+7jXS2R2czRQzR56yHRveU5NDJEOviH+hETZKSkIk5c+T23GjFUMg==";
    brace-expansion =
      npm "brace-expansion" "5.0.12"
        "sha512-YovQ3rzhaLMIrDjNDMkNS01tea93qhEhG5xy8f6+R0l+dw3Ki+5sCoIoI942iuLZTHWogWktgwVDhU09iNEimQ==";
    balanced-match =
      npm "balanced-match" "4.0.4"
        "sha512-BLrgEcRTwX2o6gGxGOCNyMvGSp35YofuYzw9h1IMTRmKqttAZZVU67bdb9Pr2vUHA8+j3i2tJfjO6C6+4myGTA==";
  };
  fridaBinding = fetchurl {
    url = "https://github.com/frida/frida/releases/download/17.23.2/frida-v17.23.2-napi-v8-linux-x64.tar.gz";
    hash = "sha256-n6j2aM6R6wNxPoVk3k+PveIyIz7pHXKcFnc/3hHbrpU=";
  };
in
stdenv.mkDerivation (finalAttrs: {
  pname = "rea";
  version = "7.1.0";

  # The registry tarball bundles its other dependencies, with prebuilt native addons for every platform.
  src = fetchurl {
    url = "https://registry.npmjs.org/rea-agents/-/rea-agents-${finalAttrs.version}.tgz";
    hash = "sha512-hUVnKHWF5V2E6S8qFzNsCb80Zy4agVynuv1+4ZzHV0Wt8vVZx2M3OESjrOKORLi5fPYysCnWhAoz4mh+obBkFg==";
  };

  nativeBuildInputs = [
    autoPatchelfHook
    makeBinaryWrapper
  ];
  buildInputs = [ stdenv.cc.cc.lib ];

  dontBuild = true;

  installPhase = ''
    runHook preInstall

    root=$out/lib/node_modules/rea-agents
    mkdir -p $root
    cp -r . $root
    rm -r $root/native/windows
    find $root/node_modules/@lydell $root/node_modules/@napi-rs -mindepth 1 -maxdepth 1 \
      -name '*-*-*' ! -name 'node-pty-linux-x64' -exec rm -r {} +
    find $root/node_modules/@napi-rs/lzma/node_modules/@napi-rs -mindepth 1 -maxdepth 1 \
      ! -name 'lzma-linux-x64-gnu' -exec rm -r {} +

    ${lib.concatStrings (
      lib.mapAttrsToList (name: tarball: ''
        mkdir $root/node_modules/${name}
        tar -xzf ${tarball} --strip-components=1 -C $root/node_modules/${name}
      '') fridaModules
    )}
    tar -xzf ${fridaBinding} -C $root/node_modules/frida

    makeWrapper ${lib.getExe nodejs_24} $out/bin/rea \
      --add-flags $root/scripts/rea.mjs \
      --set NO_UPDATE_NOTIFIER 1 \
      --set-default GHIDRA_INSTALL_DIR ${ghidra}/lib/ghidra \
      --set-default JAVA_HOME ${openjdk25} \
      --set-default REA_APKTOOL_COMMAND ${lib.getExe apktool} \
      --set-default REA_BINWALK_COMMAND ${lib.getExe binwalk} \
      --set-default REA_BROWSER_EXECUTABLE ${lib.getExe chromium} \
      --set-default REA_ILSPY_CMD_PATH ${lib.getExe ilspycmd} \
      --set-default REA_PWNTOOLS_PYTHON ${lib.getExe pwntoolsPython} \
      --set-default REA_TSHARK_COMMAND ${lib.getExe' wireshark-cli "tshark"} \
      --set-default REA_TSHARK_PRLIMIT_COMMAND ${prlimit} \
      --set-default REA_EVM_PRLIMIT_COMMAND ${prlimit} \
      --set-default REA_FIRMWARE_PRLIMIT_COMMAND ${prlimit} \
      --set-default REA_JAVASCRIPT_PRLIMIT_COMMAND ${prlimit} \
      --set-default REA_SIGROK_PRLIMIT_COMMAND ${prlimit} \
      --set-default REA_WABT_BIN_DIRECTORY ${wabt}/bin

    runHook postInstall
  '';

  passthru = {
    inherit ghidra;
    skill = "${finalAttrs.finalPackage}/lib/node_modules/rea-agents/skills/reverse-engineer-anything";
  };

  meta = {
    description = "Reverse-engineering MCP server and agent skill, with Ghidra as its native backend";
    homepage = "https://github.com/morluto/rea";
    license = lib.licenses.mit;
    mainProgram = "rea";
    platforms = [ "x86_64-linux" ];
  };
})
