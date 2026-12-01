"""Creation-time regressions from the second core review."""

from __future__ import annotations

import json
import sys
from types import SimpleNamespace
from typing import Any

import pytest

from python.core.tests.support import MemoryReporter, asynctest, single_case_eval
from trialkit.core import AtLeast, run_eval
from trialkit.core._jsontext import json_text
from trialkit.core.adapter import start_run


@pytest.mark.parametrize(
    ("overrides", "option"),
    [
        ({"trials": 10**400}, "trials"),
        ({"error_retries": 10**400}, "error_retries"),
        ({"verdict": AtLeast(10**400)}, "verdict.n"),
    ],
)
@asynctest
async def test_policy_counts_refuse_unencodable_integers(
    overrides: dict[str, Any], option: str
) -> None:
    reporter = MemoryReporter()
    calls = 0

    def task(_: str) -> str:
        nonlocal calls
        calls += 1
        return "ok"

    run = None
    try:
        with pytest.raises(ValueError, match=rf"{option}.*finite.*got.*use"):
            run = await start_run(single_case_eval(task, **overrides), reporters=[reporter])
    finally:
        if run is not None:
            await run.finish()
    assert calls == 0
    assert reporter.events == []


@asynctest
async def test_policy_counts_accept_the_largest_finite_double() -> None:
    largest = int(sys.float_info.max)
    reporter = MemoryReporter()
    run = await start_run(
        single_case_eval(
            lambda _: "ok", trials=largest, verdict=AtLeast(largest), error_retries=largest
        ),
        reporters=[reporter],
    )
    await run.finish()
    policy = json.loads(json_text(reporter.events[0]))["policy"]
    assert policy["trials"] == sys.float_info.max
    assert policy["errorRetries"] == sys.float_info.max
    assert policy["verdict"]["atLeast"] == sys.float_info.max


@pytest.mark.parametrize("close", [1, "close", []])
@asynctest
async def test_invalid_reporter_close_refuses_work(close: Any) -> None:
    events: list[object] = []
    calls = 0

    def task(_: str) -> str:
        nonlocal calls
        calls += 1
        return "right"

    reporter = SimpleNamespace(on_event=events.append, close=close)
    with pytest.raises(TypeError, match=r"reporters\[0\].close.*got.*omit close"):
        await run_eval(single_case_eval(task), reporters=[reporter])
    assert calls == 0
    assert events == []


@pytest.mark.parametrize("kind", ["absent", "none", "async"])
@asynctest
async def test_optional_reporter_close_stays_valid(kind: str) -> None:
    events: list[object] = []
    closed = 0

    async def close() -> None:
        nonlocal closed
        closed += 1

    reporter = SimpleNamespace(on_event=events.append)
    if kind != "absent":
        reporter.close = close if kind == "async" else None
    result = await run_eval(single_case_eval(lambda _: "right"), reporters=[reporter])
    assert result.summary.ok
    assert result.reporter_errors == ()
    assert closed == (1 if kind == "async" else 0)
