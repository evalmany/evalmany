"""Replay setup mistakes must not count against model quality."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any, cast

import pytest

from python.core.tests.support import equals
from trialkit.core import Dataset, EvalCase, EvalDefinition, run_eval
from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.replay import (
    Cassette,
    cassette_saver,
    read_cassette,
    recording_http,
    replay_http,
    write_cassette,
)


@pytest.mark.parametrize("media", ["application/json", "text/event-stream"])
def test_stdlib_invalid_utf8_is_a_trial_infrastructure_error(media: str) -> None:
    calls: list[HttpRequest] = []
    cassette: Cassette = []
    live = HttpResponse(200, {"content-type": media}, b"\xff")

    def upstream(request: HttpRequest) -> HttpResponse:
        calls.append(request)
        return live

    record = recording_http(upstream, cassette, save=lambda _: pytest.fail("unexpected save"))

    def task(_: str) -> str:
        return record(HttpRequest("GET", "https://model.test/", {}, b"")).body.hex()

    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="invalid response capture",
                dataset=Dataset(cases=[EvalCase("one", "", expected="ff")]),
                task=task,
                scorers=[equals],
            )
        )
    )
    case = result.cases[0]
    assert case.trials[0].outcome == "error"
    assert case.trials[0].error_class == "infrastructure"
    assert (case.failures, case.errors) == (0, 1)
    assert len(calls) == 1
    assert cassette == []


@pytest.mark.parametrize("kind", ["credential", "body", "cassette"])
def test_replay_refusals_are_misuse(kind: str) -> None:
    replay = replay_http([])

    def task(_: str) -> str:
        if kind == "cassette":
            replay_http(
                [
                    {
                        "request": {"method": "GET", "url": "https://model.test/"},
                        "responses": [{"status": 200, "body": float("inf")}],
                    }
                ]
            )
        replay(
            HttpRequest(
                "POST",
                "https://model.test/?token=hidden"
                if kind == "credential"
                else "https://model.test/",
                {},
                cast(bytes, iter((b"unbuffered",))) if kind == "body" else b"",
            )
        )
        return ""

    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="misuse",
                dataset=Dataset(cases=[EvalCase("one", "")]),
                task=task,
                scorers=[equals],
            )
        )
    )
    case = result.cases[0]
    assert case.failures == 0
    assert case.errors == 1
    assert case.trials[0].outcome == "error"
    assert case.trials[0].error_class == "misuse"


def test_upstream_type_error_remains_quality_failure() -> None:
    def upstream(_: HttpRequest) -> HttpResponse:
        raise TypeError("app task error")

    record = recording_http(upstream, [])

    def task(_: str) -> str:
        record(HttpRequest("GET", "https://model.test/", {}, b""))
        return ""

    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="upstream",
                dataset=Dataset(cases=[EvalCase("one", "")]),
                task=task,
                scorers=[equals],
            )
        )
    )
    assert result.cases[0].failures == 1
    assert result.cases[0].errors == 0


class FilesystemPath:
    def __init__(self, value: Any) -> None:
        self.value = value

    def __fspath__(self) -> Any:
        return self.value


@pytest.mark.parametrize(
    "path",
    [
        "",
        None,
        0,
        FilesystemPath(b"cassette.json"),
        FilesystemPath(b""),
        FilesystemPath(""),
        FilesystemPath(123),
    ],
)
def test_invalid_file_saver_path_is_misuse(path: Any) -> None:
    def task(_: str) -> str:
        cassette_saver(path)
        return ""

    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="invalid saver path",
                dataset=Dataset(cases=[EvalCase("one", "")]),
                task=task,
                scorers=[equals],
            )
        )
    )
    case = result.cases[0]
    assert case.outcome == "error"
    assert case.failures == 0
    assert case.trials[0].error_class == "misuse"
    assert case.reason is not None
    assert "cassette_saver: path" in case.reason


def test_shared_invalid_version_is_misuse_through_public_core() -> None:
    path = Path(__file__).parents[3] / "spec/fixtures/replay/version.json"

    def task(_: str) -> str:
        read_cassette(path)
        return ""

    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="invalid cassette version",
                dataset=Dataset(cases=[EvalCase("one", "")]),
                task=task,
                scorers=[equals],
            )
        )
    )
    case = result.cases[0]
    assert case.outcome == "error"
    assert case.failures == 0
    assert case.errors == 1
    assert case.trials[0].error_class == "misuse"
    assert case.trials[0].error is not None
    assert case.trials[0].error.name == "TypeError"
    assert "unsupported cassette version 2" in case.trials[0].error.message


@pytest.mark.parametrize("boundary", ["record", "replay", "write"])
def test_unsupported_cassette_extra_is_misuse(tmp_path: Path, boundary: str) -> None:
    path = tmp_path / "kept.json"
    write_cassette(path, [])
    previous = path.read_bytes()
    cassette: Any = [
        {
            "request": {"method": "GET", "url": "https://model.test/"},
            "responses": [{"status": 200, "body": "reply"}],
            "extra": object(),
        }
    ]

    def task(_: str) -> str:
        if boundary == "record":
            recording_http(
                lambda _: pytest.fail("unexpected upstream"),
                cassette,
                save=lambda _: pytest.fail("unexpected save"),
            )
        elif boundary == "replay":
            replay_http(cassette)
        else:
            write_cassette(path, cassette)
        return ""

    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="unsupported cassette extra",
                dataset=Dataset(cases=[EvalCase("one", "")]),
                task=task,
                scorers=[equals],
            )
        )
    )
    case = result.cases[0]
    assert case.outcome == "error"
    assert case.failures == 0
    assert case.trials[0].error_class == "misuse"
    assert path.read_bytes() == previous
