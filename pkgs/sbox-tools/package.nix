{
  alsa-lib,
  bash,
  bubblewrap,
  coreutils,
  findutils,
  gawk,
  rsync,
  util-linux,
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
  writeShellApplication,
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

  tool =
    name:
    writeShellApplication {
      inherit name;
      runtimeInputs = [
        bubblewrap
        coreutils
        findutils
        gawk
        rsync
        util-linux
        patchelf
      ];
      runtimeEnv = {
        SBOX_TOOL = name;
        SBOX_LIBRARY_PATH = libraryPath;
      };
      text = builtins.readFile ./sbox.sh;
    };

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
    tests.cache =
      runCommand "sbox-tools-cache-tests"
        {
          nativeBuildInputs = [
            bash
            coreutils
            findutils
            gawk
            rsync
            util-linux
          ];
        }
        ''
          bash ${./test.sh} ${./sbox.sh}
          touch "$out"
        '';
  };
  meta = {
    description = "Run a shared, read-only s&box SDK: sbox-cli, and the editor, game and server through per-process overlays";
    platforms = [ "x86_64-linux" ];
    mainProgram = "sbox-cli";
  };
}
