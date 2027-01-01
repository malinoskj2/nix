{
  blood-kit,
  curl,
  fzf,
  openssh,
}:

blood-kit.buildTool {
  pname = "media-web";
  directory = ./.;
  description = "Find the media host's web UIs and open them in Firefox";
  runtimeInputs = [
    curl
    fzf
    openssh
  ];
}
