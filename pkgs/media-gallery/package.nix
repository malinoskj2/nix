{
  bubblewrap,
  coreutils,
  fetchurl,
  ffmpeg-headless,
  glibc,
  lib,
  mailcap,
  makeWrapper,
  nodejs_24,
  openssl,
  stdenvNoCC,
  util-linux,
  writeShellApplication,
}:
let
  fontsource =
    name: version: hash:
    fetchurl {
      url = "https://registry.npmjs.org/@fontsource${name}/-/${baseNameOf name}-${version}.tgz";
      inherit hash;
    };
  fonts = [
    (fontsource "-variable/newsreader" "5.3.0"
      "sha512-rrzYi43qMpbzwuFtf9OkWH8sxAPVPcQQQEwXpPtwaKYeJ8yVg5aLs5kawmo1f2Q1t1M38TLmEKCkGVDsYwgdFw=="
    )
    (fontsource "-variable/ibm-plex-sans" "5.3.0"
      "sha512-agG8tXFEo0hD9+J7npa4vbbWult52eMLVaQ6WQRlhs/iCAojrMAoejru85W9HTVXHfyUj96KM7gp/KGAS87XaQ=="
    )
    (fontsource "/ibm-plex-mono" "5.3.0"
      "sha512-eTgnZjZEGk1QtD3ZstF+Vclo2HLAni8YMy34/DxllwZvyz1lR/1RF/xTiAquOBO7MvqBx8D2Ig2WCPMVfdZu7Q=="
    )
  ];
  fontFiles = [
    "newsreader-latin-opsz-normal.woff2"
    "newsreader-latin-opsz-italic.woff2"
    "ibm-plex-sans-latin-wght-normal.woff2"
    "ibm-plex-mono-latin-400-normal.woff2"
    "ibm-plex-mono-latin-500-normal.woff2"
  ];
  runtimePath = lib.makeBinPath [
    ffmpeg-headless
    glibc.bin
    util-linux
  ];
  # Runs media-gallery from PATH, which the package's wrapper points at itself.
  hubJail = writeShellApplication {
    name = "media-gallery-hub";
    runtimeInputs = [
      bubblewrap
      coreutils
    ];
    text = builtins.readFile ./hub-jail.sh;
  };
  mimeTypes = "${mailcap}/etc/mime.types";
  serverVersion = "media-gallery Python/3.13.17";
in
stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "media-gallery";
  version = "1";
  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./package.json
      (lib.fileset.difference (lib.fileset.fileFilter (
        file:
        builtins.any file.hasExt [
          "ts"
          "js"
          "html"
          "css"
        ]
      ) ./.) ./tests)
    ];
  };
  nativeBuildInputs = [ makeWrapper ];
  dontBuild = true;
  passthru.tests.unit = finalAttrs.finalPackage.overrideAttrs {
    nativeCheckInputs = [
      nodejs_24
      openssl
    ];
    doCheck = true;
    doInstallCheck = true;
    checkPhase = ''
      runHook preCheck
      cp -r ${./tests} tests
      export PATH="${runtimePath}:$PATH"
      export MEDIA_GALLERY_MIME_TYPES=${mimeTypes}
      export MEDIA_GALLERY_SERVER_VERSION=${lib.escapeShellArg serverVersion}
      node --test tests/*.test.ts
      runHook postCheck
    '';
    installCheckPhase = ''
      runHook preInstallCheck
      export PATH="${runtimePath}:$PATH"
      MEDIA_GALLERY_TEST_BINARY=$out/bin/media-gallery node --test tests/packaged.ts tests/jail.ts tests/reviews.test.ts
      runHook postInstallCheck
    '';
  };
  installPhase = ''
    runHook preInstall
    mkdir -p fonts $out/lib/media-gallery/fonts
    install -m644 *.ts *.js *.html *.css package.json $out/lib/media-gallery/
    for tarball in ${lib.escapeShellArgs fonts}; do
      tar -xzf "$tarball" -C fonts --strip-components=2 package/files
    done
    for font in ${lib.escapeShellArgs fontFiles}; do
      install -Dm644 "fonts/$font" "$out/lib/media-gallery/fonts/$font"
    done
    makeWrapper ${lib.getExe nodejs_24} $out/bin/media-gallery \
      --add-flags $out/lib/media-gallery/cli.ts \
      --set MEDIA_GALLERY_MIME_TYPES ${mimeTypes} \
      --set MEDIA_GALLERY_SERVER_VERSION ${lib.escapeShellArg serverVersion} \
      --prefix PATH : ${runtimePath}
    makeWrapper ${lib.getExe hubJail} $out/bin/media-gallery-hub --prefix PATH : $out/bin
    runHook postInstall
  '';

  meta = {
    description = "Live, mobile-friendly gallery for reviewing images and videos an agent produced";
    mainProgram = "media-gallery";
  };
})
