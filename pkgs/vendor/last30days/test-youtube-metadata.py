import json
from functools import partial
from pathlib import Path
from unittest.mock import patch

from lib import youtube_yt


def relevance_search(query):
    result = youtube_yt.search_youtube(query, "2026-12-01", "2026-12-02")
    return result["items"], result.get("error")


def upload_date_search(query):
    return youtube_yt._search_recent_uploads(query, 1, "CAI%3D", 10)


fixture = Path("youtube-metadata.info.json")
fixture.write_text(
    json.dumps(
        {
            "id": "testvideo01",
            "title": "Metadata fixture",
            "upload_date": "20261201",
            "formats": [{"format_id": "fixture", "url": "https://example.invalid/video.mp4"}],
        }
    )
)

run_with_timeout = youtube_yt.subproc.run_with_timeout


def run_metadata_fixture(replacement, cmd, **kwargs):
    # Replace the network input but keep the backend's metadata options.
    options = [arg for arg in cmd if not arg.startswith(("ytsearch", "https://www.youtube.com/results?"))]
    return run_with_timeout([*options, *replacement], **kwargs)


with patch.object(youtube_yt.subproc, "run_with_timeout") as run:
    for search in (relevance_search, upload_date_search):
        run.side_effect = partial(
            run_metadata_fixture,
            ["--format", "unavailable", "--load-info-json", str(fixture)],
        )
        items, error = search("metadata fixture")
        assert [(item["video_id"], item["date"]) for item in items] == [("testvideo01", "2026-12-01")], (items, error)
        assert error is None, error
        assert "--skip-download" in run.call_args.args[0]

        run.side_effect = partial(run_metadata_fixture, ["nosuchscheme://metadata-test"])
        items, error = search("metadata failure")
        assert not items and error and "Unsupported url scheme" in error, (items, error)

        block = "Sign in to confirm you’re not a bot"
        run.side_effect = None
        run.return_value = youtube_yt.subproc.SubprocResult(
            0, fixture.read_text(), f"WARNING: [youtube] testvideo01: {block}"
        )
        items, error = search("metadata blocked")
        assert not items and error and block in error, (items, error)
