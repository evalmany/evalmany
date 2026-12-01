"""Scorer cancellation cannot pass or wait for an unrelated trial timeout."""

from __future__ import annotations

import asyncio
import contextlib
from typing import Any

import pytest

from python.core.tests.support import MemoryReporter, asynctest
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    ScoreValue,
    TrialContext,
    run_eval,
    scorer,
)
from trialkit.core.adapter import (
    CaseMarks,
    EvalTestContext,
    create_eval_suite,
    eval_settings,
)


async def cancel_scorer(mode: str) -> None:
    if mode == "self":
        current = asyncio.current_task()
        assert current is not None
        current.cancel()
        await asyncio.sleep(0)
    raise asyncio.CancelledError("scorer cancelled itself")


@pytest.mark.parametrize("mode", ["raise", "self"])
@asynctest
async def test_caught_scorer_cancellation_stays_an_error(mode: str) -> None:
    reporter = MemoryReporter()
    caught = False

    @scorer(name="cancels", version="1")
    async def cancels(case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
        await cancel_scorer(mode)
        raise AssertionError("unreachable")

    async def body(test: EvalTestContext) -> None:
        nonlocal caught
        try:
            await test.score(cancels, "output")
        except asyncio.CancelledError:
            caught = True

    suite = create_eval_suite(
        eval_settings("caught scorer cancellation", task=lambda value: value),
        [("a", CaseMarks())],
        reporters=[reporter],
    )
    with pytest.raises(InfrastructureError, match="CancelledError"):
        await suite.cases[0].run(body)
    assert caught
    assert await suite.close() == []
    trial = next(event for event in reporter.events if event["type"] == "TrialCompleted")
    assert trial["outcome"] == "error"
    assert trial["errorClass"] == "infrastructure"
    assert trial["scores"] == []
    summary = next(event["summary"] for event in reporter.events if event["type"] == "RunCompleted")
    assert summary["ok"] is False
    assert "stoppedBy" not in summary


@pytest.mark.parametrize("mode", ["raise", "self"])
@asynctest
async def test_cancelled_scorer_stops_a_pending_sibling(mode: str) -> None:
    entered = asyncio.Event()
    stopped = asyncio.Event()
    hold = asyncio.Event()

    @scorer(name="cancels", version="1")
    async def cancels(case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
        await entered.wait()
        await cancel_scorer(mode)
        raise AssertionError("unreachable")

    @scorer(name="waiting", version="1")
    async def waiting(case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
        entered.set()
        try:
            await hold.wait()
        finally:
            stopped.set()
        return ScoreValue(1, passed=True)

    result = await run_eval(
        EvalDefinition(
            "cancel scorer siblings",
            Dataset(cases=[EvalCase(id="a", input="input")]),
            lambda value: value,
            [cancels, waiting],
        ),
        # A real timer is only a safety net; no elapsed-time assertion decides this test.
        trial_timeout_ms=1000,
    )
    assert stopped.is_set()
    assert not hold.is_set()
    trial = result.cases[0].trials[0]
    assert trial.error is not None
    assert trial.error.name == "CancelledError"
    assert trial.error_class == "infrastructure"
    assert result.summary.stopped_by is None
    assert not result.summary.ok


@asynctest
async def test_caller_cancellation_keeps_its_owner() -> None:
    entered = asyncio.Event()
    stopped = asyncio.Event()
    reporter = MemoryReporter()

    @scorer(name="waiting", version="1")
    async def waiting(case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()
        return ScoreValue(1, passed=True)

    running = asyncio.create_task(
        run_eval(
            EvalDefinition(
                "caller scorer cancellation",
                Dataset(cases=[EvalCase(id="a", input="input")]),
                lambda value: value,
                [waiting],
            ),
            reporters=[reporter],
        )
    )
    await entered.wait()
    running.cancel()
    with pytest.raises(asyncio.CancelledError):
        await running
    assert stopped.is_set()
    summary = next(event["summary"] for event in reporter.events if event["type"] == "RunCompleted")
    assert summary["stoppedBy"] == "signal"
    assert summary["ok"] is False
    assert not any(event["type"] == "CaseCompleted" for event in reporter.events)


@asynctest
async def test_caught_cancellation_stops_test_form_siblings() -> None:
    entered = asyncio.Event()
    stopped = asyncio.Event()
    hold = asyncio.Event()
    reporter = MemoryReporter()

    @scorer(name="cancels", version="1")
    async def cancels(case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
        await entered.wait()
        raise asyncio.CancelledError("scorer cancelled itself")

    @scorer(name="waiting", version="1")
    async def waiting(case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
        entered.set()
        try:
            await hold.wait()
        finally:
            stopped.set()
        return ScoreValue(1, passed=True)

    async def body(test: EvalTestContext) -> None:
        sibling = asyncio.create_task(test.score(waiting, "output"))
        with contextlib.suppress(asyncio.CancelledError):
            await test.score(cancels, "output")
        await asyncio.gather(sibling, return_exceptions=True)

    suite = create_eval_suite(
        eval_settings(
            "caught cancellation siblings", task=lambda value: value, trial_timeout_ms=1000
        ),
        [("a", CaseMarks())],
        reporters=[reporter],
    )
    with pytest.raises(InfrastructureError, match="CancelledError"):
        await suite.cases[0].run(body)
    assert stopped.is_set()
    assert not hold.is_set()
    assert await suite.close() == []
