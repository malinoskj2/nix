{
  coreutils,
  esbuild,
  ffmpeg,
  lib,
  libpng,
  libxkbcommon,
  mediamtx,
  nodejs-slim,
  pkg-config,
  runCommand,
  runCommandCC,
  wayland,
  wayland-protocols,
  wayland-scanner,
  wf-recorder,
  wl-clipboard,
  wlroots,
  writeShellApplication,
  writeShellScript,
}:
let
  protocols = lib.concatStringsSep " " [
    "${wlroots.src}/protocol/wlr-virtual-pointer-unstable-v1.xml"
    "${wlroots.src}/protocol/virtual-keyboard-unstable-v1.xml"
    "${wayland-protocols}/share/wayland-protocols/staging/ext-image-capture-source/ext-image-capture-source-v1.xml"
    "${wayland-protocols}/share/wayland-protocols/staging/ext-image-copy-capture/ext-image-copy-capture-v1.xml"
    "${wayland-protocols}/share/wayland-protocols/staging/ext-foreign-toplevel-list/ext-foreign-toplevel-list-v1.xml"
  ];

  helpers =
    runCommandCC "game-stream-helpers"
      {
        nativeBuildInputs = [
          pkg-config
          wayland-scanner
        ];
        buildInputs = [
          libpng
          libxkbcommon
          wayland
        ];
      }
      ''
        for proto in ${protocols}; do
          name=$(basename "$proto" .xml)
          wayland-scanner client-header "$proto" "$name-client-protocol.h"
          wayland-scanner private-code "$proto" "$name-protocol.c"
        done
        cp ${./wl-capture.h} wl-capture.h
        mkdir -p $out/bin
        for program in ${./wl-input-bridge.c} ${./wl-still.c}; do
          name=$(basename "$program" .c)
          $CC -O2 -Wall -Wextra -Werror -I. "$program" ./*-protocol.c \
            $(pkg-config --cflags --libs wayland-client xkbcommon libpng) -o "$out/bin/''${name#*-}"
        done
      '';

  recorder = wf-recorder.overrideAttrs (old: {
    patches = (old.patches or [ ]) ++ [ ./wf-recorder.patch ];
  });

  # wl-paste runs this at each change, with the text on stdin: one line, empty when there is none.
  clipboardLine = writeShellScript "game-stream-clipboard-line" ''
    case "$CLIPBOARD_STATE" in
      data | sensitive)
        printf '%s ' "$CLIPBOARD_STATE"
        ${coreutils}/bin/head -c "$((CLIPBOARD_MAX + 1))" | ${coreutils}/bin/base64 -w0
        ;;
    esac
    echo
  '';
  clipboardWatch = writeShellScript "game-stream-clipboard-watch" ''
    exec ${lib.getExe' wl-clipboard "wl-paste"} --type text --watch ${clipboardLine}
  '';

  tcpNoDelay = runCommandCC "game-stream-tcp-nodelay" { } ''
    mkdir -p $out/lib
    $CC -O2 -Wall -Wextra -Werror -shared -fPIC ${./tcp-nodelay.c} -o $out/lib/tcp-nodelay.so
  '';

  source = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.fileFilter (
      file: file.hasExt "ts" && !lib.hasSuffix ".test.ts" file.name
    ) ./.;
  };
  script = runCommand "game-stream-script" { nativeBuildInputs = [ esbuild ]; } ''
    cd ${source}
    esbuild game-stream.ts --bundle --platform=node --target=node24 --format=esm --outfile="$out/game-stream.mjs"
  '';
in
writeShellApplication {
  name = "game-stream";
  runtimeEnv = {
    GAME_STREAM_MEDIAMTX = lib.getExe mediamtx;
    GAME_STREAM_WF_RECORDER = lib.getExe recorder;
    GAME_STREAM_WL_COPY = lib.getExe' wl-clipboard "wl-copy";
    GAME_STREAM_CLIPBOARD_WATCH = clipboardWatch;
    GAME_STREAM_FFMPEG = lib.getExe ffmpeg;
    GAME_STREAM_BRIDGE = "${helpers}/bin/wl-input-bridge";
    GAME_STREAM_STILL = "${helpers}/bin/wl-still";
    GAME_STREAM_TCP_NODELAY = "${tcpNoDelay}/lib/tcp-nodelay.so";
    GAME_STREAM_PLAYER = "${./player.html}";
  };
  text = ''
    unset NODE_OPTIONS NODE_PATH
    exec ${lib.getExe nodejs-slim} ${script}/game-stream.mjs "$@"
  '';
  passthru = {
    inherit helpers recorder tcpNoDelay;
    tests.unit =
      runCommand "game-stream-tests"
        {
          nativeBuildInputs = [
            ffmpeg
            nodejs-slim
          ];
        }
        ''
          cp ${source}/*.ts .
          cp ${./game-stream.test.ts} game-stream.test.ts
          cp ${./files.test.ts} files.test.ts
          cp ${./player.html} player.html
          node --test game-stream.test.ts files.test.ts
          touch "$out"
        '';
  };
  meta = {
    description = "Serve a sandbox's Wayland output and audio to a browser over WebRTC on demand, encoded with NVENC AV1 where it can, with pointer-locked input";
    platforms = lib.platforms.linux;
  };
}
