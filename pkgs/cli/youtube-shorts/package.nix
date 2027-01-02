{ blood-kit, curl }:
blood-kit.buildTool {
  pname = "youtube-shorts";
  directory = ./.;
  description = "Search YouTube's Shorts-only results without downloading media";
  runtimeInputs = [ curl ];
}
