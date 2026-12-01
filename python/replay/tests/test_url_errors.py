"""Malformed URL diagnostics must not print query values or user information."""

from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.replay import read_cassette, recording_http, replay_http


def test_malformed_url_errors_omit_credentials(tmp_path: Path) -> None:
    marker = "private-url-marker"
    url = f"https://user:{marker}@model.test:bad/?token={marker}"
    rows: Any = [
        {"request": {"method": "GET", "url": url}, "responses": [{"status": 200, "body": "ok"}]}
    ]
    path = tmp_path / "cassette.json"
    path.write_text(json.dumps({"version": 1, "entries": rows}), "utf-8")
    for operation in (
        lambda: replay_http([], redact_query=["token"])(HttpRequest("GET", url, {}, b"")),
        lambda: replay_http(rows),
        lambda: read_cassette(path),
    ):
        with pytest.raises(TypeError) as caught:
            operation()
        assert marker not in str(caught.value)
        assert "url" in str(caught.value).lower()


INVALID_REASONS = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/replay/urls.json").read_text("utf-8")
)["invalidReasons"]


@pytest.mark.parametrize("row", INVALID_REASONS, ids=lambda row: row["name"])
def test_invalid_url_names_the_rule_without_values(row: dict[str, str], tmp_path: Path) -> None:
    rows: Any = [
        {
            "request": {"method": "GET", "url": row["url"]},
            "responses": [{"status": 200, "body": "ok"}],
        }
    ]
    path = tmp_path / "cassette.json"
    path.write_text(json.dumps({"version": 1, "entries": rows}), "utf-8")

    def unused(_: HttpRequest) -> HttpResponse:
        pytest.fail("invalid URL reached upstream")

    operations: tuple[tuple[Callable[[], object], str], ...] = (
        (
            lambda: replay_http([], redact_query=["token"])(
                HttpRequest("GET", row["url"], {}, b"")
            ),
            "replay transport: the request URL ",
        ),
        (
            lambda: recording_http(unused, [], redact_query=["token"])(
                HttpRequest("GET", row["url"], {}, b"")
            ),
            "recording transport: the request URL ",
        ),
        (lambda: replay_http(rows), "replay transport: cassette[0].request.url "),
        (lambda: recording_http(unused, rows), "recording transport: cassette[0].request.url "),
        (lambda: read_cassette(path), f"read_cassette: {path}: cassette[0].request.url "),
    )
    for operation, prefix in operations:
        with pytest.raises(TypeError) as caught:
            operation()
        assert str(caught.value) == prefix + row["reason"]
        assert "private-url-marker" not in str(caught.value)
