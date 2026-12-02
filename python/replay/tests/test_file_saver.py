"""The shared file saver keeps completed responses on disk under overlapping requests."""

from __future__ import annotations

import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event, Lock
from types import FrameType
from typing import Any

import pytest

from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.replay import (
    Cassette,
    _files,
    cassette_saver,
    read_cassette,
    recording_http,
    replay_http,
)
from trialkit.replay._json import dumps
from trialkit.replay._state import State


@pytest.fixture(autouse=True)
def unbounded_barriers(monkeypatch: pytest.MonkeyPatch) -> None:
    class UnboundedEvent(Event):
        def wait(self, timeout: float | None = None) -> bool:
            assert timeout is None, "non-timer replay tests must use unbounded barriers"
            return super().wait()

    monkeypatch.setattr(f"{__name__}.Event", UnboundedEvent)


def test_overlapping_file_saves_serialize_snapshot_and_replacement(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "cassette.json"
    rows: Cassette = [
        {
            "request": {"method": "GET", "url": "https://model.test/replies"},
            "responses": [{"status": 200, "body": "first"}],
        }
    ]
    old_text_ready = Event()
    release_first = Event()

    def gated_encode(value: object, *, pretty: bool = False) -> str:
        text = dumps(value, pretty=pretty)
        if not old_text_ready.is_set():
            old_text_ready.set()
            release_first.wait()
        return text

    class ObservedLock:
        def __init__(self) -> None:
            self.lock = Lock()

        def __enter__(self) -> None:
            if not self.lock.acquire(blocking=False):
                release_first.set()
                self.lock.acquire()

        def __exit__(self, *_error: object) -> None:
            self.lock.release()

    monkeypatch.setattr(_files, "dumps", gated_encode)
    monkeypatch.setattr(_files, "Lock", ObservedLock)
    saver = cassette_saver(path)

    def save(*, first: bool) -> None:
        try:
            saver(rows)
        except BaseException:
            old_text_ready.set()
            release_first.set()
            raise
        finally:
            if not first:
                # An unlocked second writer can replace the file before the old encoder resumes.
                release_first.set()

    with ThreadPoolExecutor(max_workers=2) as workers:
        old = workers.submit(save, first=True)
        try:
            old_text_ready.wait()
            rows[0]["responses"].append({"status": 200, "body": "second"})
            new = workers.submit(save, first=False)
            release_first.wait()
        finally:
            release_first.set()
        old.result()
        new.result()
    assert read_cassette(path) == rows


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
