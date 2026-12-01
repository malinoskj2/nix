{
  config,
  inputs,
  lib,
  pkgs,
  ...
}:
let
  inherit (pkgs.stdenv.hostPlatform) system;
  cfg = config.programs.tohru;
  voice = cfg.assistant.voice.enable;
  upstreamPackage = inputs.tohru.packages.${system}.default or null;
  # Without voice the package leaves out the voice service and its speech dependencies.
  package = if upstreamPackage == null then null else upstreamPackage.override { withVoice = voice; };
  voiceCudaCache = "${config.xdg.cacheHome}/tohru/cuda-cache";
  voicePython = pkgs.writeShellScript "tohru-voice-python" ''
    export CUDA_CACHE_PATH=${lib.escapeShellArg voiceCudaCache}
    exec ${pkgs.qwen3-tts-python}/bin/python3 "$@"
  '';
in
{
  imports = [ inputs.tohru.homeManagerModules.default ];

  programs.tohru = {
    enable = package != null;
    package = lib.mkIf (package != null) package;
    systemd.enable = true;
    polkit.enable = true;
    lock.style = "flooded-monolith";
    settings.bar.preferred_output = config.desktop.monitors.main.output;
    assistant = lib.mkMerge [
      {
        voice.enable = lib.mkDefault true;
        orcaBot = {
          enable = lib.mkDefault true;
          bot = "Tohru";
        };
      }
      (lib.mkIf voice (
        let
          localModels = config.services.local-models;
          aliases = if localModels.cacheTiers == null then "by-name" else "source-by-name";
          models = "${localModels.root}/${aliases}";
        in
        {
          orcaBot = {
            voiceChat = "quick";
            quickVoice.transport = "api";
          };
          voice = {
            vadModel = "${models}/silero-vad/silero-vad-v6.2.3.onnx";
            asrModel = "${models}/voice-asr";
            turnModel = "${models}/voice-turn/smart-turn-v3.2-cpu.onnx";
          };
          tts.model = "${models}/voice-kokoro";
          voiceProfiles = lib.mkIf (package != null) {
            # The user units may not see MODEL_ROOT from the session variables.
            modelRoot = config.services.local-models.root;
            high = {
              enable = true;
              python = "${voicePython}";
              ttsModel = "voice-tomoko";
              ttsSpeaker = "kuroki_tomoko";
            };
          };
        }
      ))
    ];
  };

  home.packages = [ pkgs.grimblast ];
  home.sessionVariables.XDG_SCREENSHOTS_DIR = "${config.home.homeDirectory}/Pictures/Screenshots";
  systemd.user.tmpfiles.rules = [
    "d %h/Pictures/Screenshots - - - -"
  ]
  ++ lib.optional voice "d ${voiceCudaCache} - - - -";
}
