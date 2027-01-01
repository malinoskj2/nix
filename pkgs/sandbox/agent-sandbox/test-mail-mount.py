"""Check the per-bot broker sockets the launcher mounts for each workdir."""

import json
import os
import pathlib
import subprocess
import tempfile
import unittest

EGRESS = pathlib.Path(__file__).with_name("egress.sh")


class MailBotTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = pathlib.Path(self.tmp.name)
        self.bots = self.home / ".orca" / "bots"
        for path in ("kanna/workspaces/x", "elma", "qa-2", "Bad_Name"):
            (self.bots / path).mkdir(parents=True)
        (self.home / "orca" / "workspaces" / "nix" / "w").mkdir(parents=True)
        (self.home / "elsewhere").mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def bot(self, workdir):
        result = subprocess.run(
            ["bash", "-c", f'source "{EGRESS}"; mail_bot'],
            env={**os.environ, "HOME": str(self.home), "workdir": str(workdir)},
            capture_output=True,
            text=True,
        )
        return result.stdout.strip() if result.returncode == 0 else None

    def test_exact_bot_home(self):
        self.assertEqual(self.bot(self.bots / "kanna"), "kanna")
        self.assertEqual(self.bot(f"{self.bots / 'elma'}/"), "elma")

    def test_mounts_only_the_current_bots_directories(self):
        mail = self.home / "mail"
        vault = self.home / "vault"
        github = self.home / "github"
        config = self.home / "egress.json"
        config.write_text(json.dumps({"sandbox": {"mail": str(mail), "vault": str(vault), "github": str(github)}}))
        for name in ("elma", "qa-2"):
            for root in (mail, vault, github):
                (root / name).mkdir(parents=True)

        def mounts(workdir):
            result = subprocess.run(
                ["bash", "-c", f'source "{EGRESS}"; bot_socket_mounts; printf "%s\\n" "${{egress_args[@]}}"'],
                env={
                    **os.environ,
                    "HOME": str(self.home),
                    "workdir": str(workdir),
                    "AGENT_SANDBOX_EGRESS_CONFIG": str(config),
                },
                check=True,
                capture_output=True,
                text=True,
            )
            return result.stdout.splitlines()

        self.assertEqual(
            mounts(self.bots / "qa-2"),
            [
                "--volume",
                f"{mail}/qa-2:/run/agent-mail:ro",
                "--volume",
                f"{vault}/qa-2:/run/agent-vault:ro",
                "--volume",
                f"{github}/qa-2:/run/agent-github:ro",
            ],
        )
        self.assertEqual(mounts(self.bots / "kanna" / "workspaces" / "x"), [""])
        self.assertEqual(mounts(self.bots / "Bad_Name"), [""])

    def test_workers_get_none(self):
        self.assertIsNone(self.bot(self.bots / "kanna" / "workspaces" / "x"))
        self.assertIsNone(self.bot(self.bots / "kanna" / "workspaces"))
        self.assertIsNone(self.bot(self.home / "orca" / "workspaces" / "nix" / "w"))
        self.assertIsNone(self.bot(self.bots))
        self.assertIsNone(self.bot(self.bots / "Bad_Name"))
        self.assertIsNone(self.bot(self.bots / "missing"))

    def test_symlinks_get_none(self):
        worktree = self.home / "orca" / "workspaces" / "nix" / "w"
        (worktree / "link").symlink_to(self.bots / "kanna")
        self.assertIsNone(self.bot(worktree / "link"))
        (self.bots / "lucoa").symlink_to(self.home / "elsewhere")
        self.assertIsNone(self.bot(self.bots / "lucoa"))
        (self.bots / "chad").symlink_to(self.bots / "kanna")
        self.assertIsNone(self.bot(self.bots / "chad"))
        (self.bots / "kanna" / "workspaces" / "up").symlink_to(self.bots / "elma")
        self.assertIsNone(self.bot(self.bots / "kanna" / "workspaces" / "up"))

    def test_symlinked_bots_directory_resolves(self):
        real = self.home / "real-bots"
        real.mkdir()
        (real / "tohru").mkdir()
        alt = self.home / "alt"
        alt.mkdir()
        (alt / ".orca").mkdir()
        (alt / ".orca" / "bots").symlink_to(real)
        result = subprocess.run(
            ["bash", "-c", f'source "{EGRESS}"; mail_bot'],
            env={**os.environ, "HOME": str(alt), "workdir": str(alt / ".orca" / "bots" / "tohru")},
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.stdout.strip(), "tohru")


if __name__ == "__main__":
    unittest.main()
