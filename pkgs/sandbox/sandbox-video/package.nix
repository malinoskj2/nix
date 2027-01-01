{
  blood-kit,
  ffmpeg,
  nodejs-slim,
  runCommand,
}:
blood-kit.buildTool {
  pname = "sandbox-video";
  directory = ./.;
  description = "Export a plain local video as high-quality H.264 with NVIDIA video or libx264";
  runtimeInputs = [ ffmpeg ];
  tests = tool: {
    export =
      runCommand "sandbox-video-export-tests"
        {
          nativeBuildInputs = [
            ffmpeg
            nodejs-slim
          ];
          SANDBOX_VIDEO = "${tool}/bin/.sandbox-video-wrapped";
        }
        ''
          node --test ${./test.mjs}
          touch "$out"
        '';
  };
}
