import contextlib
import io
import json
import os
from pathlib import Path
import runpy
import stat
import sys
from unittest.mock import Mock, patch

from colab_cli import auth
from colab_keyring import ColabKeyring
import keyring
import secretstorage


token = Path("token.json")
login = {
    "token": "first",
    "client_id": "test",
    "client_secret": "unused",
    "refresh_token": "renew",
    "expiry": "2000-01-01T00:00:00Z",
}


def extract():
    with patch.object(sys, "argv", ["reader", str(token)]):
        runpy.run_path(os.environ["READER"], run_name="__main__")


with patch("secretstorage.dbus_init"), patch("secretstorage.Collection") as collection:
    host = collection.return_value
    host.ensure_not_locked.side_effect = secretstorage.LockedException()
    try:
        extract()
    except secretstorage.LockedException:
        pass
    else:
        raise AssertionError("read a locked collection")
    host.search_items.assert_not_called()
    host.ensure_not_locked.side_effect = None
    host.search_items.return_value = iter([])
    try:
        extract()
    except SystemExit as e:
        assert e.code == 3
    else:
        raise AssertionError("missed logout")
    item = Mock()
    item.get_secret.return_value = json.dumps(login).encode()
    host.search_items.return_value = iter([item])
    extract()
    host.search_items.assert_called_with({"service": "google-colab-cli", "username": "oauth_token"})
    item.get_secret.assert_called_once_with()
    host.unlock.assert_not_called()

ColabKeyring.source = token
token.chmod(0o400)
assert isinstance(keyring.get_keyring(), ColabKeyring)
assert keyring.get_password("other", "oauth_token") is None
response = Mock(status=200, data=b'{"access_token":"second","expires_in":3600}')
errors = io.StringIO()
with (
    contextlib.redirect_stderr(errors),
    patch.object(auth, "Request", return_value=Mock(return_value=response)) as refresh,
    patch.object(auth, "_run_remote_flow", side_effect=AssertionError("unexpected interactive login")),
):
    for _ in range(2):
        keyring.set_keyring(ColabKeyring())
        assert auth.get_credentials().credentials.token == "second"
    refresh.assert_called_once()
    assert json.loads(token.read_bytes()) == login
    cache = Path(os.environ["XDG_RUNTIME_DIR"]) / "colab-access.json"
    assert stat.S_IMODE(cache.stat().st_mode) == 0o600
    assert "renew" not in cache.read_text()
    token.unlink()
    assert keyring.get_password("google-colab-cli", "oauth_token") is None
    token.write_text(json.dumps(login | {"token": "new-login", "expiry": "2099-01-01T00:00:00Z"}))
    assert auth.get_credentials().credentials.token == "new-login"
assert not errors.getvalue(), errors.getvalue()
