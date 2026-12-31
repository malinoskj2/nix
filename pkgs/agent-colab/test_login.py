import json
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

import secretstorage

LOGIN = {"client_id": "test", "client_secret": "unused", "refresh_token": "renew"}


class LoginTest(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.target = Path(folder.name) / "login.json"
        self.bus = patch("secretstorage.dbus_init").start()
        self.keyring = patch("secretstorage.Collection").start().return_value
        self.addCleanup(patch.stopall)

    def hold(self, *secrets):
        self.keyring.search_items.return_value = iter(
            [Mock(**{"get_secret.return_value": secret}) for secret in secrets]
        )

    def read(self):
        with patch.object(sys, "argv", ["reader", str(self.target)]):
            runpy.run_path(str(Path(__file__).with_name("login.py")), run_name="__main__")

    def test_hands_over_only_what_renews_the_login(self):
        self.hold(json.dumps({**LOGIN, "token": "access", "expiry": "2000-01-01T00:00:00Z"}).encode())
        self.read()
        self.assertEqual(json.loads(self.target.read_text()), LOGIN)
        self.keyring.search_items.assert_called_with({"service": "google-colab-cli", "username": "oauth_token"})
        self.keyring.unlock.assert_not_called()

    def test_a_locked_keyring_is_not_a_logout(self):
        self.keyring.ensure_not_locked.side_effect = secretstorage.LockedException()
        with self.assertRaises(secretstorage.LockedException):
            self.read()
        self.keyring.search_items.assert_not_called()

    def test_a_missing_item_is_a_logout(self):
        self.hold()
        with self.assertRaises(SystemExit) as stopped:
            self.read()
        self.assertEqual(stopped.exception.code, 3)

    def test_an_incomplete_login_is_refused(self):
        self.hold(json.dumps({**LOGIN, "refresh_token": ""}).encode())
        with self.assertRaises(SystemExit) as stopped:
            self.read()
        self.assertEqual(stopped.exception.code, 1)
        self.assertFalse(self.target.exists())


if __name__ == "__main__":
    unittest.main()
