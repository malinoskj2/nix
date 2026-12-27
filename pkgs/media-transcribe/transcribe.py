import argparse
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace

CATALOG_ALIAS = "whisper-large-v3-turbo"
HUB_MODEL = "large-v3-turbo"
PARAKEET_ALIAS = "parakeet-tdt-0.6b-v3"
PARAKEET_FILES = ("encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt")
PARAKEET_LANGUAGES = frozenset("bg cs da de el en es et fi fr hr hu it lt lv mt nl pl pt ro ru sk sl sv uk".split())
SAMPLE_RATE = 16_000


def timestamp(seconds):
    milliseconds = round(seconds * 1000)
    hours, milliseconds = divmod(milliseconds, 3_600_000)
    minutes, milliseconds = divmod(milliseconds, 60_000)
    seconds, milliseconds = divmod(milliseconds, 1000)
    return f"{hours:02}:{minutes:02}:{seconds:02},{milliseconds:03}"


def catalog_model(alias, files):
    load_root = os.environ.get("MODEL_LOAD_ROOT")
    path = Path(load_root) / alias if load_root else None
    if path is None or not path.is_dir():
        root = os.environ.get("MODEL_ROOT")
        if not root:
            return None, "MODEL_ROOT is not set"
        try:
            entry = json.loads((Path(root) / "readiness.json").read_text())["entries"][alias]
        except (OSError, ValueError, KeyError, TypeError) as error:
            return None, f"no readiness for {alias} in {root} ({type(error).__name__})"
        if not isinstance(entry, dict):
            return None, f"invalid readiness for {alias} in {root}"
        if entry.get("status") != "ready":
            return None, f"{alias} is {entry.get('status', 'unknown')} in {root}"
        path = Path(root) / "by-name" / alias
    missing = next((name for name in files if not (path / name).is_file()), None)
    return (None, f"{path} has no {missing}") if missing else (path, None)


def require_catalog_model(parser, alias, files):
    path, reason = catalog_model(alias, files)
    if path is None:
        parser.error(
            f"{alias} unavailable: {reason}. On the host, run "
            "`systemctl --user start local-models-sync.service`, then check `local-models preflight`."
        )
    return path


def whisper_model(args, parser, catalog_only=False):
    from faster_whisper import WhisperModel

    cache = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "faster-whisper"
    options = {"download_root": str(cache)}
    name = args.model
    if catalog_only or name == CATALOG_ALIAS:
        name = str(require_catalog_model(parser, CATALOG_ALIAS, ("model.bin",)))
        options = {"local_files_only": True}
    elif name is None:
        local, reason = catalog_model(CATALOG_ALIAS, ("model.bin",))
        if local:
            name = str(local)
            options = {"local_files_only": True}
        else:
            name = HUB_MODEL
            print(
                f"media-transcribe: catalog model unavailable: {reason}; falling back to {HUB_MODEL} in {cache}, "
                "which may download it. On the host, run `systemctl --user start local-models-sync.service` "
                "and check `local-models status`.",
                file=sys.stderr,
            )
    model = WhisperModel(
        name,
        device=args.device,
        compute_type="float16" if args.device == "cuda" else "int8",
        **options,
    )
    return name, model


def parakeet_segments(path, audio, chunks):
    from sherpa_onnx import OfflineRecognizer

    recognizer = OfflineRecognizer.from_transducer(
        *(str(path / filename) for filename in PARAKEET_FILES),
        num_threads=min(4, len(os.sched_getaffinity(0))),
        sample_rate=SAMPLE_RATE,
        feature_dim=128,
        model_type="nemo_transducer",
        provider="cpu",
    )
    for chunk in chunks:
        start, end = chunk["start"], chunk["end"]
        stream = recognizer.create_stream()
        stream.accept_waveform(SAMPLE_RATE, audio[start:end])
        recognizer.decode_stream(stream)
        result = stream.result
        if not result.text.strip():
            continue
        duration = (end - start) / SAMPLE_RATE
        first, last = 0, duration
        if result.timestamps:
            first = min(max(result.timestamps[0], 0), duration)
            if result.durations and result.durations[-1] > 0:
                last = min(result.timestamps[-1] + result.durations[-1], duration)
            if last <= first:
                first, last = 0, duration
        yield SimpleNamespace(start=start / SAMPLE_RATE + first, end=start / SAMPLE_RATE + last, text=result.text)


def transcribe_parakeet(args, parser):
    language = args.language
    probability = 1.0
    if language is not None and language not in PARAKEET_LANGUAGES:
        name, model = whisper_model(args, parser, catalog_only=True)
        print(f"media-transcribe: Parakeet does not support {language}; using Whisper.", file=sys.stderr)
        segments, info = model.transcribe(str(args.input), language=language, vad_filter=True)
        return name, segments, info
    if args.device != "cpu":
        parser.error(f"{PARAKEET_ALIAS} currently supports --device cpu")

    path = require_catalog_model(parser, PARAKEET_ALIAS, PARAKEET_FILES)
    from faster_whisper.audio import decode_audio
    from faster_whisper.vad import VadOptions, get_speech_timestamps

    audio = decode_audio(str(args.input), sampling_rate=SAMPLE_RATE)
    chunks = get_speech_timestamps(audio, VadOptions(max_speech_duration_s=15)) if audio.size else []
    if language is None and chunks:
        from numpy import concatenate

        name, model = whisper_model(args, parser, catalog_only=True)
        samples = []
        remaining = 30 * SAMPLE_RATE
        for chunk in chunks:
            start = chunk["start"]
            sample = audio[start : min(chunk["end"], start + remaining)]
            samples.append(sample)
            remaining -= sample.size
            if not remaining:
                break
        language, probability, _ = model.detect_language(audio=concatenate(samples))
        if language not in PARAKEET_LANGUAGES:
            print(
                f"media-transcribe: Parakeet does not support detected language {language}; using Whisper.",
                file=sys.stderr,
            )
            segments, info = model.transcribe(audio, language=language, vad_filter=True)
            return name, segments, SimpleNamespace(language=info.language, language_probability=probability)
    if language is None:
        probability = None
    segments = parakeet_segments(path, audio, chunks) if chunks else ()
    return PARAKEET_ALIAS, segments, SimpleNamespace(language=language, language_probability=probability)


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="media-transcribe", description="Transcribe one local audio/video file, then exit and unload the model."
    )
    parser.add_argument("input", type=Path)
    parser.add_argument("--output-dir", type=Path, required=True, help="New directory for text, JSON and SRT outputs")
    parser.add_argument(
        "--model",
        help=f"{PARAKEET_ALIAS} (CPU), a Whisper model name, or a local CTranslate2 directory; "
        f"default: {CATALOG_ALIAS}, falling back to cached {HUB_MODEL}",
    )
    parser.add_argument("--language", help="Language code; omitted means detect automatically")
    parser.add_argument("--device", choices=["cpu", "cuda"], default="cpu")
    args = parser.parse_args(argv)

    if not args.input.is_file():
        parser.error(f"Input is not a file: {args.input}")
    if args.output_dir.exists():
        parser.error(f"Output directory already exists: {args.output_dir}")

    if args.model == PARAKEET_ALIAS:
        name, segments, info = transcribe_parakeet(args, parser)
    else:
        name, model = whisper_model(args, parser)
        segments, info = model.transcribe(str(args.input), language=args.language, vad_filter=True)
    args.output_dir.mkdir(parents=True, exist_ok=False)
    records = []
    with (args.output_dir / "transcript.txt").open("x") as text, (args.output_dir / "transcript.srt").open("x") as srt:
        for index, segment in enumerate(segments, 1):
            content = segment.text.strip()
            records.append({"start": segment.start, "end": segment.end, "text": content})
            text.write(content + "\n")
            srt.write(f"{index}\n{timestamp(segment.start)} --> {timestamp(segment.end)}\n{content}\n\n")
    with (args.output_dir / "transcript.json").open("x") as output:
        json.dump(
            {
                "input": str(args.input.resolve()),
                "model": name,
                "language": info.language,
                "language_probability": info.language_probability,
                "segments": records,
            },
            output,
            ensure_ascii=False,
            indent=2,
        )
        output.write("\n")
    print(args.output_dir.resolve())


if __name__ == "__main__":
    main()
