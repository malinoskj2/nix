{ blood-kit, yt-dlp }:
blood-kit.buildTool {
  pname = "youtube-captions";
  directory = ./.;
  description = "Write a YouTube video's timed captions as JSON without fetching media";
  runtimeInputs = [ yt-dlp ];
}
