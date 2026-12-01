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


async def cancel_scorer(mode: str) -> ScoreValue:
    if mode != "raise":
        current = asyncio.current_task()
        assert current is not None
        current.cancel()
        if mode == "return":
            return ScoreValue(1, passed=True, data=[2])
        if mode in ("suppressed", "cleared"):
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.sleep(0)
            if mode == "cleared":
                current.uncancel()
            return ScoreValue(1, passed=True, data=[2])
        await asyncio.sleep(0)
    raise asyncio.CancelledError("scorer cancelled itself")


@pytest.mark.parametrize("mode", ["raise", "self", "return", "suppressed"])
@asynctest
async def test_caught_scorer_cancellation_stays_an_error(mode: str) -> None:
    reporter = MemoryReporter()
    caught = False

    @scorer(name="cancels", version="1")
    async def cancels(case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
        return await cancel_scorer(mode)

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


@pytest.mark.parametrize("mode", ["raise", "self", "return", "suppressed"])
@asynctest
async def test_cancelled_scorer_stops_a_pending_sibling(mode: str) -> None:
    entered = asyncio.Event()
    stopped = asyncio.Event()
    hold = asyncio.Event()

    @scorer(name="cancels", version="1")
    async def cancels(case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
        await entered.wait()
        return await cancel_scorer(mode)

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
    assert trial.scores == ()
    assert result.summary.stopped_by is None
    assert not result.summary.ok


@pytest.mark.parametrize("mode", ["suppressed", "cleared"])
@asynctest
async def test_definition_scorer_must_clear_a_cancellation_to_supply_a_score(mode: str) -> None:
    @scorer(name="recovers", version="1")
    async def recovers(*_: Any) -> ScoreValue:
        return await cancel_scorer(mode)

    result = await run_eval(
        EvalDefinition(
            "scorer cancellation count",
            Dataset(cases=[EvalCase(id="a", input="input")]),
            lambda value: value,
            [recovers],
        )
    )
    trial = result.cases[0].trials[0]
    if mode == "cleared":
        assert trial.outcome == "pass"
        assert trial.scores[0].data == [2]
        assert result.summary.ok
    else:
        assert trial.outcome == "error"
        assert trial.error is not None
        assert trial.error.name == "CancelledError"
        assert trial.error_class == "infrastructure"
        assert trial.scores == ()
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


@pytest.mark.parametrize("mode", ["raise", "return"])
@pytest.mark.parametrize("handling", ["no prior error", "caught", "uncaught", "shielded"])
@asynctest
async def test_cancellation_stops_test_form_siblings(mode: str, handling: str) -> None:
    entered = asyncio.Event()
    stopped = asyncio.Event()
    hold = asyncio.Event()
    reporter = MemoryReporter()
    prior = "first scorer failed"

    @scorer(name="earlier", version="1")
    async def earlier(case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
        raise InfrastructureError(prior)

    @scorer(name="cancels", version="1")
    async def cancels(case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
        await entered.wait()
        return await cancel_scorer(mode)

    @scorer(name="waiting", version="1")
    async def waiting(case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
        entered.set()
        try:
            await hold.wait()
        finally:
            stopped.set()
        return ScoreValue(1, passed=True)

    async def body(test: EvalTestContext) -> None:
        if handling != "no prior error":
            with pytest.raises(InfrastructureError, match=prior):
                await test.score(earlier, "output")
        pending_cancel = test.score(cancels, "output")
        with contextlib.suppress(asyncio.CancelledError):
            await test.score(waiting, "output")
        if handling == "shielded":
            await asyncio.shield(pending_cancel)
            return
        if handling == "uncaught":
            await pending_cancel
            return
        with contextlib.suppress(asyncio.CancelledError):
            await pending_cancel

    suite = create_eval_suite(
        eval_settings(
            "caught cancellation siblings", task=lambda value: value, trial_timeout_ms=1000
        ),
        [("a", CaseMarks())],
        reporters=[reporter],
    )
    with pytest.raises(
        InfrastructureError, match="CancelledError" if handling == "no prior error" else prior
    ):
        await suite.cases[0].run(body)
    assert stopped.is_set()
    assert not hold.is_set()
    assert await suite.close() == []
    trial = next(event for event in reporter.events if event["type"] == "TrialCompleted")
    assert trial["outcome"] == "error"
    assert trial["scores"] == []


@pytest.mark.parametrize("owner", ["runner", "suite"])
@asynctest
async def test_external_cancellation_while_awaiting_a_scorer_keeps_its_owner(owner: str) -> None:
    entered = asyncio.Event()
    stopped = asyncio.Event()
    reporter = MemoryReporter()

    @scorer(name="waiting", version="1")
    async def waiting(*_: Any) -> ScoreValue:
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()
        return ScoreValue(1, passed=True)

    async def body(test: EvalTestContext) -> None:
        await test.score(waiting, "output")

    suite = create_eval_suite(
        eval_settings("external scorer cancellation", task=lambda value: value),
        [("a", CaseMarks())],
        reporters=[reporter],
    )
    running = asyncio.create_task(suite.cases[0].run(body))
    await entered.wait()
    if owner == "suite":
        assert await suite.close() == []
    else:
        running.cancel("runner cancelled the test")
    with pytest.raises(asyncio.CancelledError):
        await running
    assert stopped.is_set()
    await suite.close()

    assert not any(e["type"] in ("TrialCompleted", "CaseCompleted") for e in reporter.events)
    summary = next(e["summary"] for e in reporter.events if e["type"] == "RunCompleted")
    assert summary.get("stoppedBy") == ("signal" if owner == "runner" else None)
    assert summary["ok"] is False


@pytest.mark.parametrize("shielded", [False, True], ids=["direct", "shielded"])
@asynctest
async def test_scorer_cancelled_by_a_timed_out_waiter_cannot_pass(*, shielded: bool) -> None:
    entered = asyncio.Event()
    stopped = asyncio.Event()
    reporter = MemoryReporter()

    @scorer(name="waiting", version="1")
    async def waiting(*_: Any) -> ScoreValue:
        entered.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            # The callback returns normally but leaves its own task terminally cancelled.
            running = asyncio.current_task()
            assert running is not None
            running.cancel()
        finally:
            stopped.set()
        return ScoreValue(1, passed=True)

    async def body(test: EvalTestContext) -> None:
        loop = asyncio.get_running_loop()
        waiter = asyncio.create_task(test.score(waiting, "output"))
        await entered.wait()
        with pytest.raises(TimeoutError):
            async with asyncio.timeout_at(loop.time()):
                await (asyncio.shield(waiter) if shielded else waiter)
        if shielded:
            assert not waiter.done()
            waiter.cancel()
            with pytest.raises(asyncio.CancelledError):
                await waiter
        assert stopped.is_set()

    suite = create_eval_suite(
        eval_settings("timed-out score waiter", task=lambda value: value),
        [("a", CaseMarks())],
        reporters=[reporter],
    )
    with pytest.raises(InfrastructureError, match="CancelledError"):
        await suite.cases[0].run(body)
    assert await suite.close() == []
    trial = next(event for event in reporter.events if event["type"] == "TrialCompleted")
    assert trial["outcome"] == "error"
    assert trial["scores"] == []
    summary = next(event for event in reporter.events if event["type"] == "RunCompleted")
    assert summary["summary"]["ok"] is False


@pytest.mark.parametrize("mode", ["pending", "finished", "cancelled"])
@asynctest
async def test_zero_timeout_cannot_discard_a_score_call_before_its_waiter_starts(mode: str) -> None:
    reporter = MemoryReporter()
    stopped = asyncio.Event()

    @scorer(name="quality", version="1")
    async def quality(*_: Any) -> ScoreValue:
        try:
            if mode == "cancelled":
                return await cancel_scorer("return")
            if mode == "pending":
                await asyncio.Event().wait()
            return ScoreValue(0, passed=False)
        finally:
            stopped.set()

    async def body(test: EvalTestContext) -> None:
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(test.score(quality, "output"), timeout=0)

    suite = create_eval_suite(
        eval_settings("score waiter not started", task=lambda value: value),
        [("a", CaseMarks())],
        reporters=[reporter],
    )
    if mode == "cancelled":
        with pytest.raises(InfrastructureError, match="CancelledError"):
            await suite.cases[0].run(body)
    else:
        with pytest.raises(TypeError, match=r"score\(\) was not awaited"):
            await suite.cases[0].run(body)
    assert stopped.is_set()
    assert await suite.close() == []
    trial = next(event for event in reporter.events if event["type"] == "TrialCompleted")
    assert trial["outcome"] == "error"
    assert trial["errorClass"] == ("infrastructure" if mode == "cancelled" else "misuse")
    assert trial["scores"] == []
    summary = next(event["summary"] for event in reporter.events if event["type"] == "RunCompleted")
    assert summary["ok"] is False
    assert "stoppedBy" not in summary
