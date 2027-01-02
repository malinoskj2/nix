{
  blood-kit,
  coreutils,
  ffmpeg,
  hyprland,
  pulseaudio,
  wf-recorder,
}:

let
  hyprlandRecorder = wf-recorder.overrideAttrs (old: {
    postPatch = (old.postPatch or "") + ''
      # Hyprland screencopy already rotates the buffer to its displayed orientation.
      substituteInPlace src/main.cpp \
        --replace-fail 'params.transform = chosen_output->transform;' 'params.transform = 0;'
    '';
  });
in
blood-kit.buildTool {
  pname = "monitor-recorder";
  directory = ./.;
  description = "Record a Hyprland monitor with NVIDIA NVENC and desktop and microphone audio";
  runtimeInputs = [
    coreutils
    ffmpeg
    hyprland
    pulseaudio
    hyprlandRecorder
  ];
}
