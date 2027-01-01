{
  alsa-lib,
  bash,
  blood-kit,
  bubblewrap,
  coreutils,
  findutils,
  rsync,
  dbus,
  fontconfig,
  freetype,
  glib,
  harfbuzz,
  icu,
  krb5,
  lib,
  libGL,
  libice,
  libjpeg,
  libpng,
  libpulseaudio,
  libsm,
  libuuid,
  libx11,
  libxcb,
  libxcb-image,
  libxcb-keysyms,
  libxcb-render-util,
  libxcb-wm,
  libxcursor,
  libxext,
  libxfixes,
  libxi,
  libxkbcommon,
  libxrandr,
  libxrender,
  openssl,
  patchelf,
  pcre2,
  runCommand,
  stdenv,
  symlinkJoin,
  vulkan-loader,
  wayland,
  writeShellScriptBin,
  zlib,
  zstd,
}:
let
  # What the SDK's prebuilt .NET host, Qt editor and engine load from the system.
  libraryPath =
    lib.makeLibraryPath [
      alsa-lib
      dbus
      fontconfig
      freetype
      glib
      harfbuzz
      icu
      krb5
      libGL
      libice
      libjpeg
      libpng
      libpulseaudio
      libsm
      libuuid
      libx11
      libxcb
      libxcb-image
      libxcb-keysyms
      libxcb-render-util
      libxcb-wm
      libxcursor
      libxext
      libxfixes
      libxi
      libxkbcommon
      libxrandr
      libxrender
      openssl
      pcre2
      stdenv.cc.cc
      vulkan-loader
      wayland
      zlib
      zstd
    ]
    + ":/run/opengl-driver/lib";

  launch = blood-kit.buildTool {
    pname = "sbox-launch";
    directory = ./.;
    description = "Start a program of a shared, read-only s&box SDK through a per-process overlay";
    runtimeInputs = [
      bubblewrap
      coreutils
      findutils
      patchelf
      rsync
    ];
  };

  tool =
    name:
    writeShellScriptBin name ''
      exec ${lib.getExe launch} --tool ${name} --library-path ${lib.escapeShellArg libraryPath} -- "$@"
    '';

  skill = runCommand "sbox-skill" { } ''
    install -Dm644 ${./skill/SKILL.md} $out/SKILL.md
  '';
in
symlinkJoin {
  name = "sbox-tools";
  paths = map tool [
    "sbox-cli"
    "sbox-dev"
    "sbox"
    "sbox-server"
  ];
  passthru = {
    inherit libraryPath skill;
    tests.unit = launch.tests.unit;
    tests.cache =
      runCommand "sbox-tools-cache-tests"
        {
          nativeBuildInputs = [
            bash
            coreutils
            findutils
            rsync
          ];
        }
        ''
          bash ${./test.sh} ${launch}/bin/.sbox-launch-wrapped
          touch "$out"
        '';
  };
  meta = {
    description = "Run a shared, read-only s&box SDK: sbox-cli, and the editor, game and server through per-process overlays";
    platforms = [ "x86_64-linux" ];
    mainProgram = "sbox-cli";
  };
}
