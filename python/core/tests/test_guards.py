"""Run-level deadline and error-trial limit, including adapter-independent behavior."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from python.core.tests.support import MemoryReporter, equals
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    TrialContext,
    rate,
    run_eval,
)
from trialkit.core import _run as run_module


def test_max_errors_counts_retries_and_skips_partial_checks() -> None:
    calls = 0

    async def task(_: str, ctx: TrialContext) -> str:
        nonlocal calls
        calls += 1
        raise InfrastructureError("offline")

    definition = EvalDefinition(
        name="errors",
        dataset=Dataset(cases=[EvalCase(id=i, input=i, expected="right") for i in "abc"]),
        task=task,
        scorers=[equals],
        error_retries=5,
        checks=[rate("all").at_least(1)],
    )
    result = asyncio.run(run_eval(definition, max_errors=2))
    assert calls == 2
    assert result.summary.stopped_by == "maxErrors"
    assert not result.summary.ok
    assert [(c.case_id, c.outcome, len(c.trials)) for c in result.cases] == [
        ("a", "skip", 2),
        ("b", "skip", 0),
        ("c", "skip", 0),
    ]
    assert result.cases[1].reason == "error limit of 2 reached"
    assert result.checks[0].outcome == "skip"


def test_last_error_does_not_state_max_errors_when_it_prevented_no_work() -> None:
    async def task(_: str) -> str:
        raise InfrastructureError("offline")

    definition = EvalDefinition(
        name="last",
        dataset=Dataset(cases=[EvalCase(id="a", input="a", expected="right")]),
        task=task,
        scorers=[equals],
    )
    result = asyncio.run(run_eval(definition, max_errors=1))
    assert result.cases[0].outcome == "error"
    assert result.summary.stopped_by is None


def test_run_deadline_cancels_inflight_trials_and_closes_events(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    run_timeout_ms = 20
    now = 0.0
    monkeypatch.setattr(run_module, "time", SimpleNamespace(perf_counter=lambda: now))
    calls: list[str] = []
    cancelled: list[str] = []

    async def task(_: str, ctx: TrialContext) -> str:
        nonlocal now
        calls.append(ctx.case_id)
        try:
            # Make the real deadline timer cut both tasks, even on a busy runner.
            if len(calls) == 2:
                now = (run_timeout_ms + 1) / 1000
            await asyncio.Event().wait()
        finally:
            cancelled.append(ctx.case_id)
        return "right"

    reporter = MemoryReporter()
    definition = EvalDefinition(
        name="deadline",
        dataset=Dataset(cases=[EvalCase(id=i, input=i, expected="right") for i in "abc"]),
        task=task,
        scorers=[equals],
        error_retries=5,
        checks=[rate("all").at_least(1)],
    )
    result = asyncio.run(
        asyncio.wait_for(
            run_eval(
                definition, run_timeout_ms=run_timeout_ms, concurrency=2, reporters=[reporter]
            ),
            timeout=10,
        )
    )
    assert calls == ["a", "b"]
    # Concurrent cases do not promise an order for their cleanup.
    assert sorted(cancelled) == ["a", "b"]
    assert result.summary.stopped_by == "runTimeout"
    assert not result.summary.ok
    assert result.cases[2].reason == f"run timed out after {run_timeout_ms} ms"
    assert result.checks[0].outcome == "skip"
    assert reporter.events[-1]["type"] == "RunCompleted"
    assert result.reporter_errors == ()
