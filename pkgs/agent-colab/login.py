from contextlib import closing
import json
from pathlib import Path
import sys

import secretstorage


def read_token():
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
    token = read_token()
    if token is None:
        sys.exit(3)
    info = json.loads(token)
    for field in ("client_id", "client_secret", "refresh_token"):
        if not isinstance(info.get(field), str) or not info[field]:
            sys.exit(1)
    Path(sys.argv[1]).write_bytes(token)
