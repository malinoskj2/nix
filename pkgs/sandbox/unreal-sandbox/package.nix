{
  alsa-lib,
  at-spi2-atk,
  at-spi2-core,
  atk,
  bash,
  blood-kit,
  cairo,
  coreutils,
  cups,
  curl,
  dbus,
  expat,
  fontconfig,
  freetype,
  glib,
  glibc,
  gtk3,
  icu,
  krb5,
  lib,
  libdrm,
  libGL,
  libglvnd,
  libice,
  libpulseaudio,
  libsm,
  libuuid,
  libx11,
  libxcb,
  libxcomposite,
  libxcursor,
  libxdamage,
  libxext,
  libxfixes,
  libxi,
  libxinerama,
  libxkbcommon,
  libxrandr,
  libxrender,
  libxscrnsaver,
  libxtst,
  mesa,
  ncurses,
  nodejs-slim,
  nspr,
  nss,
  openssl,
  pango,
  runCommand,
  stdenv,
  symlinkJoin,
  systemd,
  unzip,
  util-linux,
  vulkan-loader,
  wayland,
  writeShellScriptBin,
  zip,
  zlib,
}:
let
  libraries = [
    alsa-lib
    atk
    at-spi2-atk
    at-spi2-core
    cairo
    cups
    dbus
    expat
    fontconfig
    freetype
    glib
    glibc
    gtk3
    icu
    krb5
    libdrm
    libGL
    libglvnd
    libpulseaudio
    libuuid
    libxkbcommon
    mesa
    ncurses
    nspr
    nss
    openssl
    pango
    stdenv.cc.cc.lib
    systemd
    vulkan-loader
    wayland
    zlib
  ];
  x11Libraries = [
    libice
    libsm
    libx11
    libxcb
    libxcomposite
    libxcursor
    libxdamage
    libxext
    libxfixes
    libxi
    libxinerama
    libxrandr
    libxrender
    libxscrnsaver
    libxtst
  ];
  libraryPath = lib.makeLibraryPath (libraries ++ x11Libraries) + ":/run/opengl-driver/lib";
  tool = blood-kit.buildTool {
    pname = "unreal-sandbox";
    directory = ./.;
    description = "Install Unreal Engine, prepare projects and run the editor in the agent sandbox";
    packages = [ "toml" ];
    runtimeEnv.UNREAL_RUNTIME_LIBRARY_PATH = libraryPath;
    runtimeInputs = [
      coreutils
      curl
      unzip
      util-linux
    ];
    tests = built: {
      engine =
        runCommand "unreal-sandbox-engine-tests"
          {
            nativeBuildInputs = [
              nodejs-slim
              zip
            ];
            UNREAL_SANDBOX = "${built}/bin/unreal-sandbox";
            UNREAL_LIBRARIES = libraryPath;
            UNREAL_BASH = lib.getExe bash;
          }
          ''
            node --test ${./test.mjs}
            touch "$out"
          '';
    };
  };
  subcommand =
    name: command:
    writeShellScriptBin name ''
      exec ${lib.getExe tool} ${command} "$@"
    '';
in
lib.extendDerivation true {
  inherit libraryPath;
  installer = symlinkJoin {
    name = "unreal-sandbox-installers";
    paths = [
      (subcommand "agent-sandbox-install-unreal" "install")
      (subcommand "agent-sandbox-install-fab" "install-fab")
    ];
  };
  tools = symlinkJoin {
    name = "unreal-sandbox-tools";
    paths = [
      tool
      (subcommand "UnrealEditor" "editor")
      (subcommand "RunUAT" "uat --")
    ];
  };
} tool
