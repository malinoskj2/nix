#!/usr/bin/env python3
"""Check the codex wrappers' --cloud flag, per-model overrides and TUI log against a fake codex."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest

WRAPPER = Path(__file__).parent / "codex.sh"
MODEL_WRAPPER = Path(__file__).parent / "codex-model.sh"
TUI_LOG_WRAPPER = Path(__file__).parent / "codex-tui-log.sh"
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

    def run_wrapper(self, *args, config=None, profiles=None):
        if config is not None:
            (self.home / "config.toml").write_text(config)
        for name, text in (profiles or {}).items():
            (self.home / f"{name}.config.toml").write_text(text)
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
            ["-c=model=gpt-6.3-astra"],
            ["-cmodel=gpt-6.3-astra"],
            ["--config", "model=gpt-6.3-astra"],
            ["-m=gpt-6.3-astra"],
            ["resume", "--last", "-m", "gpt-6.3-astra"],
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

    def test_config_without_trailing_newline(self):
        self.assertEqual(self.run_wrapper("resume", config='model = "gpt-6.3-astra"'), OVERRIDES + ["resume"])
        self.assertEqual(
            self.run_wrapper("-p", "astra", config="", profiles={"astra": 'model = "gpt-6.3-astra"'}),
            OVERRIDES + ["-p", "astra"],
        )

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

    def test_model_flag_beats_config_override(self):
        for args in (
            ["-m", "gpt-6.3-astra", "-c", 'model="gpt-6.2-sol"'],
            ["-c", 'model="gpt-6.2-sol"', "--model=gpt-6.3-astra"],
        ):
            with self.subTest(args=args):
                self.assertEqual(self.run_wrapper(*args), OVERRIDES + args)
        for args in (
            ["-m", "gpt-6.2-sol", "-c", 'model="gpt-6.3-astra"'],
            ["--config=model=gpt-6.3-astra", "-mgpt-6.2-sol"],
        ):
            with self.subTest(args=args):
                self.assertEqual(self.run_wrapper(*args), args)

    def test_config_override_beats_files(self):
        args = ["-c", 'model="gpt-6.2-sol"', "-p", "astra"]
        self.assertEqual(
            self.run_wrapper(
                *args, config='model = "gpt-6.3-astra"\n', profiles={"astra": 'model = "gpt-6.3-astra"\n'}
            ),
            args,
        )

    def test_profile_file(self):
        profiles = {"astra": 'model = "gpt-6.3-astra"\n', "sol": 'model = "gpt-6.2-sol"\n', "bare": "[x]\n"}
        for args in (["-p", "astra"], ["--profile", "astra"], ["--profile=astra"], ["-pastra"], ["-p=astra"]):
            with self.subTest(args=args):
                self.assertEqual(
                    self.run_wrapper(*args, config='model = "gpt-6.2-sol"\n', profiles=profiles), OVERRIDES + args
                )
        self.assertEqual(
            self.run_wrapper("-p", "sol", config='model = "gpt-6.3-astra"\n', profiles=profiles), ["-p", "sol"]
        )
        self.assertEqual(
            self.run_wrapper("-p", "bare", config='model = "gpt-6.3-astra"\n', profiles=profiles),
            OVERRIDES + ["-p", "bare"],
        )
        self.assertEqual(
            self.run_wrapper("-p", "missing", config='model = "gpt-6.3-astra"\n'), OVERRIDES + ["-p", "missing"]
        )

    def test_profile_name_is_not_a_subcommand(self):
        self.assertEqual(
            self.run_wrapper("-p", "app-server", config='model = "gpt-6.3-astra"\n'),
            OVERRIDES + ["-p", "app-server"],
        )

    def test_prompt_naming_a_server_is_not_a_subcommand(self):
        for args in (
            ["-m", "gpt-6.3-astra", "explain app-server"],
            ["-m", "gpt-6.3-astra", "fix it", "app-server"],
            ["exec", "-m", "gpt-6.3-astra", "mcp-server"],
            ["-m", "gpt-6.3-astra", "--add-dir", "app-server", "hi"],
            ["-s", "danger-full-access", "-m", "gpt-6.3-astra", "hi", "mcp-server"],
        ):
            with self.subTest(args=args):
                self.assertEqual(self.run_wrapper(*args), OVERRIDES + args)

    def test_servers_after_options_left_alone(self):
        for args in (
            ["-c", 'model="gpt-6.3-astra"', "--enable", "x", "app-server"],
            ["--model=gpt-6.3-astra", "-s", "read-only", "mcp-server"],
        ):
            with self.subTest(args=args):
                self.assertEqual(self.run_wrapper(*args), args)

    def test_unreadable_config_falls_back(self):
        if os.geteuid() == 0:
            self.skipTest("root reads any file")
        self.run_wrapper(config='model = "gpt-6.3-astra"\n', profiles={"astra": 'model = "gpt-6.3-astra"\n'})
        (self.home / "config.toml").chmod(0)
        (self.home / "astra.config.toml").chmod(0)
        self.assertEqual(self.run_wrapper("resume", "--last"), ["resume", "--last"])
        self.assertEqual(self.run_wrapper("-p", "astra"), ["-p", "astra"])
        self.assertEqual(self.run_wrapper("-m", "gpt-6.3-astra"), OVERRIDES + ["-m", "gpt-6.3-astra"])

    def test_config_directory_falls_back(self):
        (self.home / "config.toml").mkdir()
        self.assertEqual(self.run_wrapper("resume"), ["resume"])

    def test_after_double_dash_is_untouched(self):
        self.assertEqual(self.run_wrapper("exec", "--", "-m", "gpt-6.3-astra"), ["exec", "--", "-m", "gpt-6.3-astra"])


class TuiLog(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name) / "codex"

    def run_wrapper(self):
        subprocess.run(
            ["bash", "-euo", "pipefail", str(TUI_LOG_WRAPPER)],
            env={**os.environ, "CODEX_HOME": str(self.home)},
            check=True,
        )

    def test_file_replaces_the_log_directory(self):
        self.home.mkdir()
        self.run_wrapper()
        self.run_wrapper()
        self.assertTrue((self.home / "log/tui").is_file())

    def test_existing_directory_is_kept(self):
        (self.home / "log/tui").mkdir(parents=True)
        self.run_wrapper()
        self.assertTrue((self.home / "log/tui").is_dir())

    def test_missing_home_is_left_alone(self):
        self.run_wrapper()
        self.assertFalse(self.home.exists())

    def test_unwritable_home_is_ignored(self):
        if os.geteuid() == 0:
            self.skipTest("root writes anywhere")
        self.home.mkdir(mode=0o500)
        self.run_wrapper()
        self.assertFalse((self.home / "log").exists())


if __name__ == "__main__":
    unittest.main()
