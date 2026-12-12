#!/usr/bin/env python3
"""Check the sandbox codex wrapper's --cloud flag and per-model overrides against a fake codex."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest

WRAPPER = Path(__file__).parent / "codex.sh"
MODEL_WRAPPER = Path(__file__).parent / "codex-model.sh"
OVERRIDES = ["-c", "model_context_window=872000", "-c", "model_auto_compact_token_limit=400000"]
MODEL_FUNCTION = """
codex_model_overrides() {
  case $1 in
    'gpt-6.3-astra') model_overrides=(%s) ;;
    *) model_overrides=() ;;
  esac
}
""" % " ".join(OVERRIDES)


class Cloud(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.fake = Path(temporary.name) / "codex"
        self.fake.write_text('#!/bin/sh\nfor a; do echo "$a"; done\n')
        self.fake.chmod(0o755)

    def run_wrapper(self, *args):
        result = subprocess.run(
            ["bash", str(WRAPPER), *args],
            env={**os.environ, "CODEX": str(self.fake)},
            capture_output=True,
            text=True,
            check=True,
        )
        return result.stdout.splitlines()

    def test_default_leaves_feature_off(self):
        self.assertEqual(self.run_wrapper("resume", "--last"), ["resume", "--last"])

    def test_no_arguments(self):
        self.assertEqual(self.run_wrapper(), [])

    def test_cloud_enables_feature_and_is_kept(self):
        self.assertEqual(
            self.run_wrapper("--dangerously-bypass-approvals-and-sandbox", "--cloud", "hi there"),
            [
                "--enable",
                "tui_multi_backend",
                "--dangerously-bypass-approvals-and-sandbox",
                "--cloud",
                "hi there",
            ],
        )

    def test_subcommand_cloud_keeps_its_place(self):
        self.assertEqual(
            self.run_wrapper("resume", "--cloud", "--last"),
            ["--enable", "tui_multi_backend", "resume", "--cloud", "--last"],
        )

    def test_repeated_cloud_enables_feature_once(self):
        self.assertEqual(
            self.run_wrapper("--cloud", "resume", "--cloud"),
            ["--enable", "tui_multi_backend", "--cloud", "resume", "--cloud"],
        )

    def test_after_double_dash_is_untouched(self):
        self.assertEqual(self.run_wrapper("exec", "--", "--cloud"), ["exec", "--", "--cloud"])


class ModelOverrides(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.script = self.home / "wrapper.sh"
        self.script.write_text(
            "set -o errexit -o nounset -o pipefail\n"
            + MODEL_FUNCTION
            + MODEL_WRAPPER.read_text()
            + 'for a; do echo "$a"; done\n'
        )

    def run_wrapper(self, *args, config=None):
        if config is not None:
            (self.home / "config.toml").write_text(config)
        result = subprocess.run(
            ["bash", str(self.script), *args],
            env={**os.environ, "CODEX_HOME": str(self.home)},
            capture_output=True,
            text=True,
            check=True,
        )
        return result.stdout.splitlines()

    def test_model_flag_gets_overrides(self):
        for args in (
            ["--model", "gpt-6.3-astra"],
            ["--model=gpt-6.3-astra"],
            ["-m", "gpt-6.3-astra"],
            ["-mgpt-6.3-astra"],
            ["exec", "-m", "gpt-6.3-astra", "hi"],
            ["-c", 'model="gpt-6.3-astra"'],
            ["-c", "model = 'gpt-6.3-astra'"],
            ["--config=model=gpt-6.3-astra"],
        ):
            with self.subTest(args=args):
                self.assertEqual(self.run_wrapper(*args), OVERRIDES + args)

    def test_other_models_unchanged(self):
        for args in (["-m", "gpt-6.2-sol"], ["--model=gpt-6-luna"], ["-c", 'model="gpt-6.2-sol"']):
            with self.subTest(args=args):
                self.assertEqual(self.run_wrapper(*args, config='model = "gpt-6.3-astra"\n'), args)

    def test_last_model_wins(self):
        self.assertEqual(
            self.run_wrapper("-m", "gpt-6.3-astra", "-m", "gpt-6.2-sol"), ["-m", "gpt-6.3-astra", "-m", "gpt-6.2-sol"]
        )

    def test_config_default(self):
        self.assertEqual(
            self.run_wrapper("resume", "--last", config='model = "gpt-6.3-astra" # default\n'),
            OVERRIDES + ["resume", "--last"],
        )
        self.assertEqual(self.run_wrapper("resume", "--last", config='model = "gpt-6.2-sol"\n'), ["resume", "--last"])

    def test_config_tables_ignored(self):
        config = 'model_reasoning_effort = "low"\n[profiles.x]\nmodel = "gpt-6.3-astra"\n'
        self.assertEqual(self.run_wrapper(config=config), [])

    def test_no_config(self):
        self.assertEqual(self.run_wrapper(), [])

    def test_other_config_keys_unchanged(self):
        self.assertEqual(
            self.run_wrapper("-c", "model_reasoning_effort=gpt-6.3-astra"),
            ["-c", "model_reasoning_effort=gpt-6.3-astra"],
        )

    def test_app_server_left_alone(self):
        self.assertEqual(
            self.run_wrapper("-m", "gpt-6.3-astra", "app-server", config='model = "gpt-6.3-astra"\n'),
            ["-m", "gpt-6.3-astra", "app-server"],
        )

    def test_after_double_dash_is_untouched(self):
        self.assertEqual(self.run_wrapper("exec", "--", "-m", "gpt-6.3-astra"), ["exec", "--", "-m", "gpt-6.3-astra"])


if __name__ == "__main__":
    unittest.main()
