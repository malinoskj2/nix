import contextlib
import io
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, patch

import transcribe


class TranscribeTests(unittest.TestCase):
    def test_help_does_not_import_the_model(self):
        with patch.dict("sys.modules", {"faster_whisper": None}), contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(SystemExit) as error:
                transcribe.main(["--help"])
        self.assertEqual(error.exception.code, 0)

    def test_cuda_uses_whisper_even_when_parakeet_is_available(self):
        with tempfile.TemporaryDirectory() as directory:
            root, alias = self.catalog(directory, "ready")
            self.parakeet(root / "by-name")
            _, _, _, factory, _ = self.run_with_model(
                directory, {"MODEL_LOAD_ROOT": str(alias.parent)}, ["--device", "cuda", "--language", "en"]
            )
            self.assertEqual(factory.call_args.args, (str(alias),))
            self.assertEqual(factory.call_args.kwargs["device"], "cuda")
            self.assertEqual(factory.call_args.kwargs["compute_type"], "float16")

    def test_existing_outputs_are_preserved_without_loading_the_model(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "audio.wav"
            source.touch()
            with patch.dict("sys.modules", {"faster_whisper": None}), contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit):
                    transcribe.main([str(source), "--output-dir", directory])

    def run_with_model(self, directory, environment, argv=(), detected="en"):
        model = Mock()
        model.detect_language.return_value = (detected, 0.92, [])
        model.transcribe.return_value = (
            iter([SimpleNamespace(start=59.9996, end=61.25, text=" Hello world. ")]),
            SimpleNamespace(language=detected, language_probability=0.99),
        )
        factory = Mock(return_value=model)
        source = Path(directory) / "audio.wav"
        source.touch()
        output = source.parent / "out"
        stderr = io.StringIO()
        with (
            patch.dict(os.environ, environment, clear=True),
            patch.dict("sys.modules", {"faster_whisper": SimpleNamespace(WhisperModel=factory)}),
            contextlib.redirect_stdout(io.StringIO()),
            contextlib.redirect_stderr(stderr),
        ):
            transcribe.main([str(source), "--output-dir", str(output), *argv])
        return source, output, model, factory, stderr.getvalue()

    def catalog(self, directory, status):
        root = Path(directory) / "models"
        alias = root / "by-name" / transcribe.CATALOG_ALIAS
        alias.mkdir(parents=True)
        (alias / "model.bin").touch()
        (root / "readiness.json").write_text(json.dumps({"entries": {transcribe.CATALOG_ALIAS: {"status": status}}}))
        return root, alias

    def test_lazy_segments_are_consumed_and_written_with_timestamps(self):
        with tempfile.TemporaryDirectory() as directory:
            source, output, model, factory, _ = self.run_with_model(directory, {"HOME": directory})
            self.assertEqual((output / "transcript.txt").read_text(), "Hello world.\n")
            self.assertIn("00:01:00,000 --> 00:01:01,250", (output / "transcript.srt").read_text())
            data = json.loads((output / "transcript.json").read_text())
            self.assertEqual(data["language"], "en")
            self.assertEqual(len(data["segments"]), 1)
            self.assertEqual(factory.call_args.kwargs["device"], "cpu")
            model.transcribe.assert_called_once_with(str(source), language=None, vad_filter=True)

    def test_missing_parakeet_uses_offline_whisper(self):
        with tempfile.TemporaryDirectory() as directory:
            root, alias = self.catalog(directory, "ready")
            *_, factory, stderr = self.run_with_model(directory, {"HOME": directory, "MODEL_ROOT": str(root)})
            self.assertEqual(factory.call_args.args, (str(alias),))
            self.assertTrue(factory.call_args.kwargs["local_files_only"])
            self.assertNotIn("download_root", factory.call_args.kwargs)
            self.assertIn(f"{transcribe.PARAKEET_ALIAS} unavailable", stderr)

    def test_unready_alias_falls_back_to_the_cache_with_a_message(self):
        with tempfile.TemporaryDirectory() as directory:
            root, _ = self.catalog(directory, "missing")
            *_, factory, stderr = self.run_with_model(directory, {"HOME": directory, "MODEL_ROOT": str(root)})
            self.assertEqual(factory.call_args.args, (transcribe.HUB_MODEL,))
            self.assertEqual(factory.call_args.kwargs["download_root"], str(Path(directory) / ".cache/faster-whisper"))
            self.assertTrue(factory.call_args.kwargs["local_files_only"])
            self.assertIn("is missing", stderr)
            self.assertIn("local-models-sync.service", stderr)

    def test_missing_model_root_falls_back(self):
        with tempfile.TemporaryDirectory() as directory:
            *_, factory, stderr = self.run_with_model(directory, {"HOME": directory})
            self.assertEqual(factory.call_args.args, (transcribe.HUB_MODEL,))
            self.assertIn("MODEL_ROOT is not set", stderr)

    def test_malformed_readiness_or_missing_weights_fall_back(self):
        for damage, message in [
            (lambda root, alias: (root / "readiness.json").write_text("{"), "JSONDecodeError"),
            (lambda root, alias: (root / "readiness.json").unlink(), "FileNotFoundError"),
            (lambda root, alias: (alias / "model.bin").unlink(), "has no model.bin"),
        ]:
            with self.subTest(message), tempfile.TemporaryDirectory() as directory:
                root, alias = self.catalog(directory, "ready")
                damage(root, alias)
                *_, factory, stderr = self.run_with_model(directory, {"HOME": directory, "MODEL_ROOT": str(root)})
                self.assertEqual(factory.call_args.args, (transcribe.HUB_MODEL,))
                self.assertIn(message, stderr)

    def test_explicit_model_skips_the_catalog(self):
        with tempfile.TemporaryDirectory() as directory:
            root, _ = self.catalog(directory, "ready")
            *_, factory, stderr = self.run_with_model(
                directory, {"HOME": directory, "MODEL_ROOT": str(root)}, ["--model", "small"]
            )
            self.assertEqual(factory.call_args.args, ("small",))
            self.assertIn("download_root", factory.call_args.kwargs)
            self.assertEqual(stderr, "")

    def test_explicit_managed_whisper_uses_the_leased_model(self):
        with tempfile.TemporaryDirectory() as directory:
            alias = Path(directory) / transcribe.CATALOG_ALIAS
            alias.mkdir()
            (alias / "model.bin").touch()
            *_, factory, stderr = self.run_with_model(
                directory, {"MODEL_LOAD_ROOT": directory}, ["--model", transcribe.CATALOG_ALIAS]
            )
            self.assertEqual(factory.call_args.args, (str(alias),))
            self.assertTrue(factory.call_args.kwargs["local_files_only"])
            self.assertEqual(stderr, "")

    def test_unsupported_language_uses_managed_whisper_without_parakeet(self):
        for argv in ([], ["--model", transcribe.PARAKEET_ALIAS]):
            with self.subTest(argv), tempfile.TemporaryDirectory() as directory:
                root, alias = self.catalog(directory, "ready")
                source, output, model, factory, stderr = self.run_with_model(
                    directory, {"MODEL_ROOT": str(root)}, [*argv, "--language", "ja"]
                )
                self.assertEqual(factory.call_args.args, (str(alias),))
                self.assertTrue(factory.call_args.kwargs["local_files_only"])
                model.transcribe.assert_called_once_with(str(source), language="ja", vad_filter=True)
                self.assertIn("does not support ja", stderr)
                self.assertEqual(json.loads((output / "transcript.json").read_text())["model"], str(alias))

    def test_explicit_parakeet_requires_all_weights(self):
        with tempfile.TemporaryDirectory() as directory:
            root, _ = self.catalog(directory, "ready")
            with self.assertRaises(SystemExit):
                self.run_with_model(directory, {"MODEL_ROOT": str(root)}, ["--model", transcribe.PARAKEET_ALIAS])

    def parakeet(self, root):
        alias = root / transcribe.PARAKEET_ALIAS
        alias.mkdir()
        for filename in transcribe.PARAKEET_FILES:
            (alias / filename).touch()
        return alias

    def audio_modules(self, audio, chunks):
        return {
            "faster_whisper.audio": SimpleNamespace(decode_audio=Mock(return_value=audio)),
            "faster_whisper.vad": SimpleNamespace(VadOptions=Mock(), get_speech_timestamps=Mock(return_value=chunks)),
            "numpy": SimpleNamespace(concatenate=Mock(return_value=audio)),
        }

    def test_detected_language_selects_backend_and_keeps_probability(self):
        for language in ("fr", "zh"):
            with self.subTest(language), tempfile.TemporaryDirectory() as directory:
                root, whisper = self.catalog(directory, "ready")
                parakeet = self.parakeet(root / "by-name")
                audio = MagicMock(size=100)
                audio.__getitem__.return_value = Mock(size=100)
                chunks = [{"start": 0, "end": 100}]
                with (
                    patch.dict("sys.modules", self.audio_modules(audio, chunks)),
                    patch.object(transcribe, "parakeet_segments", return_value=[]) as recognize,
                ):
                    _, output, model, factory, _ = self.run_with_model(
                        directory, {"MODEL_LOAD_ROOT": str(parakeet.parent)}, detected=language
                    )
                factory.assert_called_once()
                model.detect_language.assert_called_once_with(audio=audio)
                data = json.loads((output / "transcript.json").read_text())
                self.assertEqual(data["language"], language)
                self.assertEqual(data["language_probability"], 0.92)
                if language == "fr":
                    recognize.assert_called_once_with(parakeet, audio, chunks)
                    model.transcribe.assert_not_called()
                    self.assertEqual(data["model"], transcribe.PARAKEET_ALIAS)
                else:
                    recognize.assert_not_called()
                    model.transcribe.assert_called_once_with(audio, language="zh", vad_filter=True)
                    self.assertEqual(data["model"], str(whisper))

    def test_cues_split_on_whole_words_and_keep_text_if_token_alignment_is_missing(self):
        result = SimpleNamespace(
            text="Hello. How are you?",
            tokens=[" Hel", "lo", ".", " How", " are", " you", "?"],
            timestamps=[0.1, 0.2, 0.3, 1.0, 1.2, 1.5, 1.7],
            durations=[],
        )
        cues = list(transcribe.parakeet_cues(result, 20, 2))
        self.assertEqual(
            [(c.start, c.end, c.text.strip()) for c in cues], [(20.1, 21, "Hello."), (21, 22, "How are you?")]
        )
        result.tokens = []
        (cue,) = transcribe.parakeet_cues(result, 20, 2)
        self.assertEqual((cue.start, cue.end, cue.text), (20.1, 22, result.text))

    def test_supported_language_defaults_to_parakeet_and_writes_absolute_srt_cues(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            alias = self.parakeet(root)
            source = root / "audio.wav"
            source.touch()
            output = root / "out"
            sample_rate = transcribe.SAMPLE_RATE
            audio = range(80 * sample_rate)
            decoded_audio = MagicMock(size=len(audio))
            decoded_audio.__getitem__.side_effect = audio.__getitem__
            chunks = [
                {"start": 2 * sample_rate, "end": 4 * sample_rate},
                {"start": 68 * sample_rate, "end": 70 * sample_rate},
            ]
            recognizer = Mock()
            streams = [
                Mock(result=SimpleNamespace(text="First.", tokens=[], timestamps=[0.16, 1.12], durations=[0.08, 0.16])),
                Mock(result=SimpleNamespace(text="Last.", tokens=[], timestamps=[0.24, 1.52], durations=[0.08, 0.64])),
            ]
            recognizer.create_stream.side_effect = streams
            factory = Mock(return_value=recognizer)
            with (
                patch.dict(os.environ, {"MODEL_LOAD_ROOT": directory}, clear=True),
                patch.dict(
                    "sys.modules",
                    {
                        **self.audio_modules(decoded_audio, chunks),
                        "sherpa_onnx": SimpleNamespace(OfflineRecognizer=SimpleNamespace(from_transducer=factory)),
                    },
                ),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                transcribe.main([str(source), "--output-dir", str(output), "--language", "en"])
            self.assertEqual(
                factory.call_args.args, tuple(str(alias / filename) for filename in transcribe.PARAKEET_FILES)
            )
            self.assertEqual(factory.call_args.kwargs["provider"], "cpu")
            streams[1].accept_waveform.assert_called_once_with(sample_rate, audio[68 * sample_rate : 70 * sample_rate])
            srt = (output / "transcript.srt").read_text()
            self.assertIn("00:00:02,160 --> 00:00:03,280", srt)
            self.assertIn("00:01:08,240 --> 00:01:10,000", srt)


if __name__ == "__main__":
    unittest.main()
