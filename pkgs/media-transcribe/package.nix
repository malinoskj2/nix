{
  lib,
  pkgsWithCuda,
  python3,
  runCommand,
  stdenv,
  writeShellScriptBin,
}:
let
  python =
    (if stdenv.hostPlatform.isx86_64 then pkgsWithCuda.python3 else python3).withPackages
      (ps: [
        ps.faster-whisper
        python3.pkgs.sherpa-onnx
      ]);
in
(writeShellScriptBin "media-transcribe" ''
  exec ${lib.getExe python} ${./transcribe.py} "$@"
'').overrideAttrs
  (old: {
    passthru = (old.passthru or { }) // {
      tests.transcribe = runCommand "media-transcribe-tests" { nativeBuildInputs = [ python3 ]; } ''
        cp ${./transcribe.py} transcribe.py
        cp ${./test_transcribe.py} test_transcribe.py
        python -B -m unittest -v
        touch "$out"
      '';
    };
    meta = (old.meta or { }) // {
      description = "On-demand local audio transcription with Whisper and Parakeet";
      mainProgram = "media-transcribe";
      platforms = lib.platforms.linux;
    };
  })
