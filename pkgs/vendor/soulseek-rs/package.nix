{
  blood-kit,
  coreutils,
  fetchurl,
  installShellFiles,
  lib,
  makeBinaryWrapper,
  nodejs-slim_24,
  runCommand,
  stdenvNoCC,
  util-linux,
}:

let
  wrapper = blood-kit.buildTool {
    pname = "soulseek-rs";
    directory = ./.;
    description = "Starts soulseek-rs with no shares and the agents' login, and stops its idle daemon";
    runtimeInputs = [
      coreutils
      util-linux
    ];
    passesArguments = true;
  };
in
stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "soulseek-rs";
  version = "22.0.0";

  # The release's own .sha256 asset lists this digest.
  src = fetchurl {
    url = "https://github.com/michel/soulseek-rs/releases/download/v${finalAttrs.version}/soulseek-rs-v${finalAttrs.version}-x86_64-unknown-linux-musl.tar.gz";
    hash = "sha256-u5owAXTB9s6O5ldWn0XRnOhxIClSUqlVwTmDxSn/RuI=";
  };
  sourceRoot = ".";

  nativeBuildInputs = [
    installShellFiles
    makeBinaryWrapper
  ];

  dontConfigure = true;
  dontBuild = true;
  dontStrip = true;

  installPhase = ''
    runHook preInstall
    install -Dm755 soulseek-rs "$out/bin/soulseek-rs-unwrapped"
    install -Dm644 -t "$out/share/doc/soulseek-rs" README.md LICENSE
    makeBinaryWrapper ${lib.getExe wrapper} "$out/bin/soulseek-rs" \
      --set-default SOULSEEK_RS_UNWRAPPED "$out/bin/soulseek-rs-unwrapped"

    export HOME=$TMPDIR
    for shell in bash zsh fish; do
      ./soulseek-rs completions print "$shell" >"soulseek-rs.$shell"
    done
    installShellCompletion soulseek-rs.{bash,zsh,fish}
    ./soulseek-rs man >soulseek-rs.1
    installManPage soulseek-rs.1
    runHook postInstall
  '';

  passthru = {
    skill = runCommand "soulseek-rs-skill" { } ''
      install -Dm644 ${
        fetchurl {
          url = "https://raw.githubusercontent.com/michel/soulseek-rs/v${finalAttrs.version}/soulseek-rs/src/SKILL.md";
          hash = "sha256-7z2Xwlq+MSbOPsuUqqPe2LJylPVk/WqZh+M9j5izxjQ=";
        }
      } "$out/SKILL.md"
      patch "$out/SKILL.md" ${./skill.patch}
    '';
    tests.unit = wrapper.tests.unit;
    tests.watchdog =
      runCommand "soulseek-rs-watchdog-test"
        {
          nativeBuildInputs = [ coreutils ];
        }
        ''
          export HOME=$TMPDIR
          ${lib.getExe nodejs-slim_24} --test-concurrency=1 ${./soulseek-rs.test.mts} \
            ${lib.getExe finalAttrs.finalPackage}
          touch "$out"
        '';
  };

  meta = {
    description = "Soulseek client, with zero sharing by default and an idle watchdog for its daemon";
    homepage = "https://github.com/michel/soulseek-rs";
    license = lib.licenses.mit;
    mainProgram = "soulseek-rs";
    platforms = [ "x86_64-linux" ];
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
})
