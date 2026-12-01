"""Every Python factory refuses unusable seeded replies before upstream or save."""

from __future__ import annotations

import importlib
import json
import re
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.replay import recording_http, replay_http

SEED_PATH = "cassette[0].responses[0].body"
REFUSALS = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/replay/plain-inputs.json").read_bytes()
)


class _ReverseIteration(list[Any]):
    def __iter__(self) -> Iterator[Any]:
        return reversed(self)


class _Entry(dict[str, Any]):
    def get(self, key: Any, default: Any = None) -> Any:
        if key == "request":
            raise AssertionError("The dict subclass must not be read")
        return super().get(key, default)


class _GetterResponse(dict[str, Any]):
    @property
    def body(self) -> Any:
        raise AssertionError("The getter must not run")

    def __getitem__(self, key: str) -> Any:
        return self.body if key == "body" else super().__getitem__(key)


def invalid_cassette(shape: str) -> Any:
    request = {"method": "GET", "url": "https://model.test/unused"}
    reply = {"status": 200, "body": "seed"}
    rows: Any = [{"request": request, "responses": [reply]}]
    if shape == "reversed-entries":
        return _ReverseIteration(rows)
    if shape == "reversed-responses":
        rows[0]["responses"] = _ReverseIteration([reply, {"status": 200, "body": "second"}])
    elif shape == "object-subclass":
        rows[0] = _Entry(rows[0])
    elif shape == "toJSON":
        rows[0]["request"]["toJSON"] = lambda: pytest.fail("The hook must not run")
    elif shape == "getter":
        rows[0]["responses"][0] = _GetterResponse(reply)
    elif shape == "non-finite":
        rows[0]["responses"][0]["body"] = float("inf")
    elif shape == "cycle":
        rows[0]["responses"][0]["body"] = rows
    elif shape == "keys":
        rows[0]["responses"][0]["body"] = {1: "invalid key"}
    else:
        rows[0]["responses"][0]["body"] = object()
    return rows


@pytest.mark.parametrize(
    "factory",
    [
        "recording_http",
        "replay_http",
        "httpx-record",
        "httpx-replay",
        "httpx2-record",
        "httpx2-replay",
    ],
)
@pytest.mark.parametrize(
    ("shape", "path"),
    [(row["shape"], row["path"]) for row in REFUSALS]
    + [(shape, SEED_PATH) for shape in ("object", "cycle", "keys")],
)
def test_factory_refuses_invalid_unused_json_before_io(factory: str, shape: str, path: str) -> None:
    rows = invalid_cassette(shape)
    calls: list[int] = []
    saves: list[int] = []

    def http_upstream(_: HttpRequest) -> HttpResponse:
        calls.append(1)
        return HttpResponse(200, {}, b"{}")

    def construct() -> None:
        if factory == "recording_http":
            recording_http(
                http_upstream,
                rows,
                save=lambda _: saves.append(1),
            )
        elif factory == "replay_http":
            replay_http(rows)
        else:
            family, mode = factory.split("-")
            client = importlib.import_module(family)
            integration = importlib.import_module(f"trialkit.replay.{family}")

            def native_upstream(_: Any) -> Any:
                calls.append(1)
                return client.Response(200, json={})

            if mode == "record":
                integration.recording_transport(
                    client.MockTransport(native_upstream),
                    rows,
                    save=lambda _: saves.append(1),
                )
            else:
                integration.replay_transport(rows)

    with pytest.raises(TypeError, match=re.escape(path)):
        construct()
    assert calls == []
    assert saves == []


def test_repeated_acyclic_response_references_remain_accepted() -> None:
    shared = {"answer": 1}
    rows: Any = [
        {
            "request": {"method": "GET", "url": "https://model.test/"},
            "responses": [{"status": 200, "body": [shared, shared]}],
        }
    ]
    replay_http(rows)
