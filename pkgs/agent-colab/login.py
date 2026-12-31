from contextlib import closing
import json
from pathlib import Path
import sys

import secretstorage

FIELDS = ("client_id", "client_secret", "refresh_token")


def read_login():
    with closing(secretstorage.dbus_init()) as bus:
        collection = secretstorage.Collection(bus)
        collection.ensure_not_locked()
        items = collection.search_items({"service": "google-colab-cli", "username": "oauth_token"})
        item = next(items, None)
        if item is None:
            collection.ensure_not_locked()
            return None
        return item.get_secret()


if __name__ == "__main__":
    secret = read_login()
    if secret is None:
        sys.exit(3)
    info = json.loads(secret)
    login = {field: info.get(field) for field in FIELDS}
    if not all(isinstance(value, str) and value for value in login.values()):
        sys.exit(1)
    Path(sys.argv[1]).write_text(json.dumps(login))
