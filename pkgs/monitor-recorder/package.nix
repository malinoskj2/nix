{
  coreutils,
  ffmpeg,
  gpu-scheduler,
  hyprland,
  jq,
  lib,
  pulseaudio,
  wf-recorder,
  writeShellApplication,
  writeShellScript,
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
writeShellApplication {
  name = "monitor-recorder";
  runtimeInputs = [
    coreutils
    ffmpeg
    gpu-scheduler
    hyprland
    jq
    pulseaudio
    hyprlandRecorder
  ];
  runtimeEnv.MONITOR_RECORDER_WORKER = writeShellScript "monitor-recorder-worker" (
    builtins.readFile ./record.sh
  );
  text = builtins.readFile ./monitor-recorder.sh;
  meta = {
    description = "Record a Hyprland monitor with NVIDIA NVENC and desktop and microphone audio";
    platforms = lib.platforms.linux;
  };
}
