"""Corrupt UTF-8 is not a recorded successful JSON response or a valid cassette file."""

from __future__ import annotations

import importlib
import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.core import InfrastructureError
from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.replay import Cassette, read_cassette, recording_http

FIXTURE = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/replay/utf8.json").read_text("utf-8")
)["cases"]


@pytest.mark.parametrize("row", FIXTURE, ids=lambda row: row["name"])
@pytest.mark.parametrize("family", ["stdlib", "httpx", "httpx2"])
def test_records_only_valid_utf8_json(row: dict[str, Any], family: str) -> None:
    body = bytes.fromhex(row["hex"])
    rows: Cassette = []
    saves: list[int] = []
    if family == "stdlib":
        record = recording_http(
            lambda _: HttpResponse(200, {"content-type": "application/json"}, body),
            rows,
            save=lambda _: saves.append(1),
        )
        request = HttpRequest("GET", "https://model.test/", {}, b"")
        if row["record"]:
            assert record(request).body == body
        else:
            with pytest.raises(InfrastructureError, match="cannot capture response") as caught:
                record(request)
            assert isinstance(caught.value.__cause__, UnicodeDecodeError)
    else:
        client = importlib.import_module(family)
        integration = importlib.import_module(f"trialkit.replay.{family}")
        transport = integration.recording_transport(
            client.MockTransport(
                lambda _: client.Response(
                    200, headers={"content-type": "application/json"}, content=body
                )
            ),
            rows,
            save=lambda _: saves.append(1),
        )
        native = client.Client(transport=transport)
        live = native.get("https://model.test/")
        assert live.content == body
        if row["record"]:
            native.close()
        else:
            with pytest.raises(UnicodeDecodeError):
                live.json()
            with pytest.raises(InfrastructureError, match="not UTF-8") as caught:
                native.close()
            assert "UnicodeDecodeError" in str(caught.value)
    assert len(rows) == int(row["record"])
    assert len(saves) == int(row["record"])


@pytest.mark.parametrize("row", FIXTURE, ids=lambda row: row["name"])
def test_corrupt_file_encoding_names_its_path(row: dict[str, Any], tmp_path: Path) -> None:
    body = bytes.fromhex(row["hex"])
    bom = b"\xef\xbb\xbf" if row["name"] == "leading-bom" else b""
    if bom:
        body = body[3:]
    path = tmp_path / "cassette.json"
    path.write_bytes(
        bom
        + b'{"version":1,"entries":[{"request":{"method":"GET","url":"https://model.test/"},"responses":[{"status":200,"body":'
        + body
        + b"}]}]}"
    )
    if row["record"]:
        assert len(read_cassette(path)) == 1
    else:
        with pytest.raises(ValueError, match=r"cassette\.json"):
            read_cassette(path)
