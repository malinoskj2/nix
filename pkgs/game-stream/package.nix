{
  esbuild,
  ffmpeg,
  lib,
  libxkbcommon,
  mediamtx,
  nodejs-slim,
  pkg-config,
  runCommand,
  runCommandCC,
  wayland,
  wayland-scanner,
  wf-recorder,
  wlroots,
  writeShellApplication,
}:
let
  protocols = "${wlroots.src}/protocol";

  bridge =
    runCommandCC "wl-input-bridge"
      {
        nativeBuildInputs = [
          pkg-config
          wayland-scanner
        ];
        buildInputs = [
          libxkbcommon
          wayland
        ];
      }
      ''
        for proto in wlr-virtual-pointer-unstable-v1 virtual-keyboard-unstable-v1; do
          wayland-scanner client-header ${protocols}/$proto.xml $proto-client-protocol.h
          wayland-scanner private-code ${protocols}/$proto.xml $proto-protocol.c
        done
        mkdir -p $out/bin
        $CC -O2 -Wall -Wextra -Werror -I. ${./wl-input-bridge.c} \
          wlr-virtual-pointer-unstable-v1-protocol.c virtual-keyboard-unstable-v1-protocol.c \
          $(pkg-config --cflags --libs wayland-client xkbcommon) -o $out/bin/wl-input-bridge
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
    GAME_STREAM_WF_RECORDER = lib.getExe wf-recorder;
    GAME_STREAM_FFMPEG = lib.getExe ffmpeg;
    GAME_STREAM_BRIDGE = "${bridge}/bin/wl-input-bridge";
    GAME_STREAM_TCP_NODELAY = "${tcpNoDelay}/lib/tcp-nodelay.so";
    GAME_STREAM_PLAYER = "${./player.html}";
  };
  text = ''
    unset NODE_OPTIONS NODE_PATH
    exec ${lib.getExe nodejs-slim} ${script}/game-stream.mjs "$@"
  '';
  passthru = {
    inherit bridge tcpNoDelay;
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
          cp ${./player.html} player.html
          node --test game-stream.test.ts
          touch "$out"
        '';
  };
  meta = {
    description = "Serve a sandbox's Wayland output and audio to a browser over WebRTC on demand, encoded with NVENC AV1 where it can, with pointer-locked input";
    platforms = lib.platforms.linux;
  };
}
