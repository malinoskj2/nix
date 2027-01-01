{
  alsa-lib,
  at-spi2-atk,
  at-spi2-core,
  atk,
  cairo,
  coreutils,
  cups,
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
  nodejs,
  nodeTools,
  nspr,
  nss,
  openssl,
  pango,
  stdenv,
  symlinkJoin,
  systemd,
  unzip,
  util-linux,
  vulkan-loader,
  wayland,
  writeShellScriptBin,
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
  tool = writeShellScriptBin "unreal-sandbox" ''
    export UNREAL_RUNTIME_LIBRARY_PATH=${lib.escapeShellArg libraryPath}
    export PATH=${
      lib.makeBinPath [
        coreutils
        unzip
        util-linux
      ]
    }:"$PATH"
    exec ${lib.getExe nodejs} -- ${nodeTools}/lib/agent-sandbox/dist/unreal-sandbox.js "$@"
  '';
  subcommand =
    name: command:
    writeShellScriptBin name ''
      exec ${lib.getExe tool} ${command} "$@"
    '';
in
{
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
      (subcommand "RunUAT" "uat")
    ];
  };
}
