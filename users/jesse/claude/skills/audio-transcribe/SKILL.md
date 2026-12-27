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

For the default Whisper workflow on the RTX 5090, preflight the shared model
and run it on CUDA through the managed model launcher.

```sh
local-models preflight whisper-large-v3-turbo
HF_HUB_OFFLINE=1 local-models run whisper-large-v3-turbo -- media-transcribe \
  "$input_file" --model whisper-large-v3-turbo --device cuda --output-dir "$new_output_dir"
```

On a host without a supported GPU, use `--device cpu` (int8).

The default model is the shared catalog's `whisper-large-v3-turbo` alias
(`$MODEL_ROOT/by-name/whisper-large-v3-turbo`, faster-whisper large-v3-turbo
pinned to one Hub revision), loaded offline with `local_files_only`. Only when
`MODEL_ROOT` is unset or `readiness.json` doesn't report that alias ready does
the command fall back to `large-v3-turbo` from
`${XDG_CACHE_HOME:-~/.cache}/faster-whisper`, downloading it on first use, and
it says so on stderr. Report that fallback rather than letting the cache
become a second copy: ask for `systemctl --user start local-models-sync.service`
on the host. `--model` accepts another faster-whisper model name or a local
CTranslate2 model directory, which skips the catalog. Cached weights are files,
not a resident model. Use `--language en` or another code
when known, otherwise allow automatic detection. No transcription API key is
needed and audio stays local.

To evaluate Parakeet on CPU, select the managed NVIDIA Parakeet TDT 0.6B v3
INT8 alias explicitly. Supply `--language en` when the source is English,
or the appropriate source language code when known.

```sh
local-models preflight parakeet-tdt-0.6b-v3 whisper-large-v3-turbo
HF_HUB_OFFLINE=1 local-models run parakeet-tdt-0.6b-v3 whisper-large-v3-turbo -- \
  media-transcribe "$input_file" --model parakeet-tdt-0.6b-v3 --device cpu \
  --language en --output-dir "$new_output_dir"
```

With Parakeet selected, omitted language uses the managed Whisper model for
detection. Explicit or detected languages outside Parakeet's supported set
use managed Whisper end to end. Preflight only Parakeet when the known source
language is supported and stage only that alias for those CPU runs. Request
host synchronization if a required alias is missing.

The command writes `transcript.txt`, `transcript.json` and `transcript.srt`.
Use those timestamps when quoting audio. Note uncertain wording rather than
inventing speech. These are speech transcripts, not speaker diarization.
Report output paths and any partial failure; a failed run can leave partial
outputs, so retry into a fresh directory. Keep the command in the foreground
until completion, and follow shared media storage rules afterward.
