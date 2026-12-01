"""Every Python factory refuses unusable seeded replies before upstream or save."""

from __future__ import annotations

import importlib
from typing import Any

import pytest

from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.replay import recording_http, replay_http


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
@pytest.mark.parametrize("bad", ["object", "cycle", "keys"])
def test_factory_refuses_invalid_unused_json_before_io(factory: str, bad: str) -> None:
    cycle: list[Any] = []
    cycle.append(cycle)
    body: Any = object() if bad == "object" else cycle if bad == "cycle" else {1: "invalid key"}
    rows: Any = [
        {
            "request": {"method": "GET", "url": "https://model.test/unused"},
            "responses": [{"status": 200, "body": body}],
        }
    ]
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

    with pytest.raises(TypeError, match=r"cassette\[0\]\.responses\[0\]\.body"):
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
