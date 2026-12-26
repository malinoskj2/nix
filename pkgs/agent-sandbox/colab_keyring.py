from hashlib import sha256
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile

from keyring.backend import KeyringBackend


class ColabKeyring(KeyringBackend):
    priority = 1
    source = Path("/run/agent-colab/token.json")

    def get_password(self, service, username):
        if (service, username) != ("google-colab-cli", "oauth_token"):
            return None
        try:
            token = self.source.read_bytes()
        except FileNotFoundError:
            return None
        self.version = sha256(token).hexdigest()
        self.cache = Path(os.environ["XDG_RUNTIME_DIR"]) / "colab-access.json"
        try:
            cached = json.loads(self.cache.read_bytes())
            if cached["version"] == self.version:
                return json.dumps(json.loads(token) | {"token": cached["token"], "expiry": cached["expiry"]})
        except (FileNotFoundError, ValueError, KeyError, TypeError):
            pass
        return token.decode()

    def set_password(self, service, username, password):
        if (service, username) != ("google-colab-cli", "oauth_token") or not hasattr(self, "version"):
            raise ValueError("Sign in to Colab on the host")
        info = json.loads(password)
        with NamedTemporaryFile(dir=self.cache.parent, mode="w", delete_on_close=False) as temp:
            json.dump({"version": self.version, "token": info["token"], "expiry": info["expiry"]}, temp)
            temp.close()
            os.replace(temp.name, self.cache)
