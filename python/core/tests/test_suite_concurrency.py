"""Look-ahead cancellation, trial policy, and budget bounds in the shared adapter."""

from __future__ import annotations

import asyncio
import contextlib
import json
from typing import Any

import pytest

from evalmany.core import Dataset, EvalCase, EvalDefinition, TrialContext
from evalmany.core.adapter import CaseMarks, create_eval_suite, create_suite, eval_settings
from python.core.tests.support import SPEC, MemoryReporter, asynctest, equals

_CAPACITY = json.loads((SPEC / "fixtures/suite-close.json").read_text("utf-8"))
_ABORT = json.loads((SPEC / "fixtures/abort-origin.json").read_text("utf-8"))


@pytest.mark.parametrize("row", _CAPACITY["requestedCases"])
@asynctest
async def test_requested_failure_is_not_dropped_at_capacity(row: dict[str, Any]) -> None:
    case_ids = _CAPACITY["outOfWindow"]["caseIds"]
    limit = row["concurrency"]
    full = asyncio.Event()
    release = asyncio.Event()
    reporter = MemoryReporter()
    entered: list[str] = []
    running = peak = 0

    async def task(case_id: str) -> str:
        nonlocal peak, running
        entered.append(case_id)
        running += 1
        peak = max(peak, running)
        if len(entered) == limit:
            full.set()
        await release.wait()
        running -= 1
        return "wrong" if case_id == "c" else case_id

    suite = create_suite(
        EvalDefinition(
            "requested failure",
            Dataset(cases=[EvalCase(id=i, input=i, expected=i) for i in case_ids]),
            task,
            [equals],
        ),
        concurrency=limit,
        reporters=[reporter],
    )
    by_name = {test.name: test for test in suite.tests}
    requested = [asyncio.create_task(by_name[name].run()) for name in row["requestOrder"]]
    try:
        await full.wait()
        before_release = entered.copy()
        release.set()
        reports = await asyncio.gather(*requested, return_exceptions=True)
    finally:
        release.set()
        problems = await suite.close()
    assert before_release == row["beforeRelease"]
    assert peak == limit
    assert sorted(entered) == case_ids
    by_name_report = dict(zip(row["requestOrder"], reports, strict=True))
    assert isinstance(by_name_report["c"], AssertionError)
    for name in ("a", "b"):
        report = by_name_report[name]
        assert not isinstance(report, BaseException)
        assert report.status == "pass"
    assert problems == []
    summary = reporter.events[-1]["summary"]
    assert not summary["ok"]
    assert {key: summary["cases"][key] for key in ("pass", "fail", "skip")} == {
        "pass": 2,
        "fail": 1,
        "skip": 0,
    }


@asynctest
async def test_filter_error_cancels_inflight_lookahead() -> None:
    entered = asyncio.Event()
    cancelled: list[str] = []

    async def task(_: str, ctx: TrialContext) -> str:
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.append(ctx.case_id)
        return "right"

    def select(case: EvalCase[str, str]) -> bool:
        if case.id == "b":
            raise ValueError("filter broke")
        return True

    definition = EvalDefinition(
        name="throwing",
        dataset=Dataset(cases=[EvalCase(id=i, input=i, expected="right") for i in "abc"]),
        task=task,
        scorers=[equals],
    )
    suite = create_suite(definition, concurrency=2, filter=select)
    first = asyncio.create_task(suite.tests[0].run())
    await entered.wait()
    with pytest.raises(asyncio.CancelledError):
        await first
    with pytest.raises(ValueError, match="filter broke"):
        await suite.tests[1].run()
    assert cancelled == ["a"]
    assert any("run stopped early by error" in line for line in await suite.close())


@asynctest
async def test_cancelling_current_test_cancels_other_cases() -> None:
    both = asyncio.Event()
    calls: list[str] = []
    cancelled: list[str] = []

    async def task(_: str, ctx: TrialContext) -> str:
        calls.append(ctx.case_id)
        if len(calls) == 2:
            both.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.append(ctx.case_id)
        return "right"

    definition = EvalDefinition(
        name="cancelled",
        dataset=Dataset(cases=[EvalCase(id=i, input=i, expected="right") for i in "abc"]),
        task=task,
        scorers=[equals],
    )
    suite = create_suite(definition, concurrency=2)
    first = asyncio.create_task(suite.tests[0].run())
    await both.wait()
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    await suite.close()
    assert calls == ["a", "b"]
    assert sorted(cancelled) == ["a", "b"]


@asynctest
async def test_concurrent_budget_is_a_bound_and_preserves_early_stop() -> None:
    calls: list[int] = []

    async def task(_: str, ctx: TrialContext) -> str:
        calls.append(ctx.trial)
        ctx.add_usage(input_tokens=1)
        await asyncio.sleep(0)
        return "wrong"

    definition = EvalDefinition(
        name="budget",
        trials=3,
        dataset=Dataset(cases=[EvalCase(id=i, input=i, expected="right") for i in "abcd"]),
        task=task,
        scorers=[equals],
    )
    reporter = MemoryReporter()
    suite = create_suite(definition, concurrency=2, token_budget=1, reporters=[reporter])
    for test in suite.tests:
        with contextlib.suppress(AssertionError):
            await test.run()
    assert any("run stopped early by tokenBudget" in line for line in await suite.close())
    assert 1 <= len(calls) <= 2
    assert all(trial == 1 for trial in calls)
    assert reporter.events[-1]["summary"]["usage"]["inputTokens"] == len(calls)


@pytest.mark.parametrize("form", ["definition", "test"])
@pytest.mark.parametrize("remaining", [False, True])
@asynctest
async def test_session_interrupt_only_stops_unfinished_selection(
    form: str, *, remaining: bool
) -> None:
    reporter = MemoryReporter()
    selected = ["a", "b"] if remaining else ["a"]
    if form == "definition":
        suite = create_suite(
            EvalDefinition(
                "interrupted",
                Dataset(cases=[EvalCase(id=i, input=i, expected=i) for i in "ab"]),
                lambda value: value,
                [equals],
            ),
            reporters=[reporter],
        )
        suite.select(selected)
        await suite.tests[0].run()
        problems = await suite.close(interrupted=True)
    else:
        body_suite = create_eval_suite(
            eval_settings("interrupted", task=lambda value: value, reporters=[reporter]),
            [(i, CaseMarks()) for i in "ab"],
        )
        body_suite.select(selected)
        await body_suite.cases[0].run(lambda _: None)
        problems = await body_suite.close(interrupted=True)
    summary = reporter.events[-1]["summary"]
    assert summary["ok"] is not remaining
    assert summary.get("stoppedBy") == ("signal" if remaining else None)
    assert bool(problems) is remaining


@asynctest
async def test_interrupted_worker_still_owns_started_lookahead() -> None:
    reporter = MemoryReporter()
    started = asyncio.Event()

    async def task(value: str) -> str:
        if value == "b":
            started.set()
            await asyncio.Event().wait()
        await started.wait()
        return value

    suite = create_suite(
        EvalDefinition(
            "lookahead",
            Dataset(cases=[EvalCase(id=i, input=i, expected=i) for i in "ab"]),
            task,
            [equals],
        ),
        concurrency=2,
        reporters=[reporter],
    )
    await suite.tests[0].run()
    await suite.close(interrupted=True, owned={"a"})
    assert reporter.events[-1]["summary"]["stoppedBy"] == "signal"


@pytest.mark.parametrize("concurrency", _ABORT["closeDuringCancellation"])
@asynctest
async def test_close_preserves_cancellation_during_cleanup(concurrency: int) -> None:
    entered = asyncio.Event()
    cleaning = asyncio.Event()
    release = asyncio.Event()
    reporter = MemoryReporter()
    first, second = _ABORT["caseIds"]

    async def task(value: str) -> str:
        if value == second:
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                cleaning.set()
                await release.wait()
        return value

    suite = create_suite(
        EvalDefinition(
            "interrupted",
            Dataset(cases=[EvalCase(id=i, input=i, expected=i) for i in (first, second)]),
            task,
            [equals],
        ),
        concurrency=concurrency,
        reporters=[reporter],
    )
    await suite.tests[0].run()
    owner = asyncio.create_task(suite.tests[1].run())
    await entered.wait()
    # With look-ahead the trial may already be running before the runner joins it.
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    owner.cancel(_ABORT["reason"])
    await cleaning.wait()
    asyncio.get_running_loop().call_soon(release.set)
    problems = await suite.close()
    with pytest.raises(asyncio.CancelledError) as caught:
        await owner
    summary = reporter.events[-1]["summary"]
    assert summary["ok"] is _ABORT["caller"]["ok"]
    assert summary["stoppedBy"] == _ABORT["caller"]["stoppedBy"]
    assert caught.value.args == (_ABORT["reason"],)
    assert any("run stopped early by signal" in line for line in problems)


@pytest.mark.parametrize("action", ["close", "caller"])
@pytest.mark.parametrize("error_retries", [0, 1])
@asynctest
async def test_concurrent_abort_origin(action: str, error_retries: int) -> None:
    contract = _ABORT
    entered = asyncio.Event()
    release = asyncio.Event()
    reporter = MemoryReporter()
    calls: list[str] = []
    cleaned: list[str] = []

    async def task(_: str, ctx: TrialContext) -> str:
        calls.append(ctx.case_id)
        if len(calls) == len(contract["caseIds"]):
            entered.set()
        try:
            await release.wait()
        finally:
            for _turn in range(3):
                await asyncio.sleep(0)
            cleaned.append(ctx.case_id)
        return "right"

    suite = create_suite(
        EvalDefinition(
            "parallel abort origin",
            Dataset(
                cases=[EvalCase(id=id, input=id, expected="right") for id in contract["caseIds"]]
            ),
            task,
            [equals],
            trials=contract["trials"],
            error_retries=error_retries,
        ),
        concurrency=contract["concurrency"],
        reporters=[reporter],
    )
    owner = asyncio.create_task(suite.tests[0].run())
    await entered.wait()
    try:
        if action == "caller":
            owner.cancel(contract["reason"])
            with pytest.raises(asyncio.CancelledError):
                await owner
        problems = await suite.close()
        if action == "caller":
            assert any("run stopped early by signal" in line for line in problems)
        else:
            assert problems == []
        assert calls == contract["caseIds"]
        assert sorted(cleaned) == sorted(contract["caseIds"])
        summary = reporter.events[-1]["summary"]
        assert summary["ok"] is contract[action]["ok"]
        assert summary.get("stoppedBy") == contract[action].get("stoppedBy")
    finally:
        release.set()
        await asyncio.gather(owner, return_exceptions=True)
        await suite.close()
