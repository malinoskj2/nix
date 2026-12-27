---
name: audio-transcribe
description: Transcribe a local audio or video file to text, timestamped JSON and subtitles. Load the model only for the requested transcription and exit when complete; use video-download first for an online video URL.
---

# Audio transcription

Use the Nix-installed `media-transcribe` command. It runs as a
foreground batch job, not a service. The model is loaded only by this command
and released when its process exits. Do not start a daemon, preload or warm a
model at login, or leave a transcription worker running after the task.

Use a local input file, retrieving archived assets first if necessary. Pick a
new output-directory path under `.tmp/audio-transcribe/`; the command creates
that directory and refuses to overwrite an existing one.

The CPU default is NVIDIA Parakeet TDT 0.6B v3 (INT8 ONNX). For a known
source language, check the supported codes in `media-transcribe --help`.
Pass the actual code to skip detection. This example assumes English.

```sh
local-models preflight parakeet-tdt-0.6b-v3
HF_HUB_OFFLINE=1 media-transcribe "$input_file" --language en --output-dir "$new_output_dir"
```

For a known language outside that list, preflight only `whisper-large-v3-turbo`
and pass its language code in the same command. The CLI selects Whisper.

When the language is unknown, omit `--language`. Whisper detects the language
and handles transcription if Parakeet does not support it.

```sh
local-models preflight parakeet-tdt-0.6b-v3 whisper-large-v3-turbo
HF_HUB_OFFLINE=1 media-transcribe "$input_file" --output-dir "$new_output_dir"
```

Read any usage notes from preflight. Report missing aliases and request host
sync. If Parakeet is unavailable and Whisper is ready, preflight Whisper alone
and use `--model whisper-large-v3-turbo`. The default also falls back to
Whisper when Parakeet files are missing. Report any fallback to the existing
faster-whisper cache. Keep downloads disabled.

Explicit `--model parakeet-tdt-0.6b-v3` requires the managed CPU model for
supported speech. `--model` also accepts a faster-whisper name or local
CTranslate2 directory. For requested CUDA transcription, use the managed
launcher with Whisper.

```sh
local-models preflight whisper-large-v3-turbo
HF_HUB_OFFLINE=1 local-models run whisper-large-v3-turbo -- media-transcribe \
  "$input_file" --device cuda --output-dir "$new_output_dir"
```

The command writes `transcript.txt`, `transcript.json` and `transcript.srt`.
Use those timestamps when quoting audio. Note uncertain wording rather than
inventing speech. These are speech transcripts, not speaker diarization.
Report output paths and any partial failure; a failed run can leave partial
outputs, so retry into a fresh directory. Keep the command in the foreground
until completion, and follow shared media storage rules afterward.
