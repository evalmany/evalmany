"""The shared file saver keeps completed responses on disk under overlapping requests."""

from __future__ import annotations

import importlib
import os
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from types import FrameType
from typing import Any

import pytest

from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.replay import (
    Cassette,
    cassette_saver,
    read_cassette,
    recording_http,
    replay_http,
)
from trialkit.replay._state import State


@pytest.fixture(autouse=True)
def unbounded_barriers(monkeypatch: pytest.MonkeyPatch) -> None:
    class UnboundedEvent(Event):
        def wait(self, timeout: float | None = None) -> bool:
            assert timeout is None, "non-timer replay tests must use unbounded barriers"
            return super().wait()

    monkeypatch.setattr(f"{__name__}.Event", UnboundedEvent)


@pytest.mark.parametrize("adapter", ["stdlib", "httpx", "httpx2"])
def test_overlapping_file_saves_keep_both_responses(
    adapter: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "cassette.json"
    rows: Cassette = []
    first_replacing = Event()
    second_appended = Event()
    release = Event()
    replace = os.replace

    def gated_replace(source: Any, target: Any) -> None:
        if not first_replacing.is_set():
            first_replacing.set()
            release.wait()
        replace(source, target)

    monkeypatch.setattr(os, "replace", gated_replace)
    saver = cassette_saver(path)

    def save(cassette: Cassette) -> None:
        if len(cassette) == 2:
            second_appended.set()
        saver(cassette)

    if adapter == "stdlib":
        record = recording_http(
            lambda _: HttpResponse(200, {"content-type": "application/json"}, b'"ok"'),
            rows,
            save=save,
        )

        def call(number: int) -> None:
            assert record(HttpRequest("GET", f"https://model.test/{number}", {}, b"")).status == 200

        def replay() -> None:
            replayed = replay_http(read_cassette(path))
            for number in (1, 2):
                assert (
                    replayed(HttpRequest("GET", f"https://model.test/{number}", {}, b"")).body
                    == b'"ok"'
                )

    else:
        client = importlib.import_module(adapter)
        integration = importlib.import_module(f"trialkit.replay.{adapter}")
        transport = integration.recording_transport(
            client.MockTransport(lambda _: client.Response(200, json="ok")), rows, save=save
        )

        def call(number: int) -> None:
            assert (
                transport.handle_request(
                    client.Request("GET", f"https://model.test/{number}")
                ).status_code
                == 200
            )

        def replay() -> None:
            with client.Client(
                transport=integration.replay_transport(read_cassette(path))
            ) as native:
                for number in (1, 2):
                    assert native.get(f"https://model.test/{number}").json() == "ok"

    with ThreadPoolExecutor(max_workers=2) as workers:
        first = workers.submit(call, 1)
        first_replacing.wait()
        second = workers.submit(call, 2)
        try:
            second_appended.wait()
        finally:
            release.set()
        first.result()
        second.result()
    replay()


def test_saver_can_snapshot_an_entry_while_its_publication_is_paused(tmp_path: Path) -> None:
    published = Event()
    release = Event()

    rows: Cassette = []
    paused = False

    def pause_after_publication(frame: FrameType, event: str, _arg: object) -> Any:
        nonlocal paused
        if frame.f_code is not State.add.__code__:
            return None
        if event == "line" and len(rows) == 2 and not published.is_set():
            paused = True
            published.set()
            release.wait()
        return pause_after_publication

    path = tmp_path / "published.json"
    saver = cassette_saver(path)
    record = recording_http(
        lambda _: HttpResponse(200, {"content-type": "application/json"}, b'"ok"'),
        rows,
        save=saver,
    )
    record(HttpRequest("GET", "https://model.test/one", {}, b""))

    def record_second() -> HttpResponse:
        # Observe the real list write without supplying a custom cassette container.
        previous = sys.gettrace()
        sys.settrace(pause_after_publication)
        try:
            return record(HttpRequest("GET", "https://model.test/two", {}, b""))
        finally:
            sys.settrace(previous)
            published.set()

    with ThreadPoolExecutor(max_workers=1) as workers:
        pending = workers.submit(record_second)
        published.wait()
        try:
            assert paused
            saver(rows)
            assert len(read_cassette(path)) == 2
        finally:
            release.set()
        assert pending.result().status == 200
    replay = replay_http(read_cassette(path))
    for target in ("one", "two"):
        assert replay(HttpRequest("GET", f"https://model.test/{target}", {}, b"")).body == b'"ok"'
