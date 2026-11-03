"""Run-level deadline and error-trial limit, including adapter-independent behavior."""

from __future__ import annotations

import asyncio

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


def test_run_deadline_cancels_inflight_trials_and_closes_events() -> None:
    calls: list[str] = []
    cancelled: list[str] = []

    async def task(_: str, ctx: TrialContext) -> str:
        calls.append(ctx.case_id)
        try:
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
    # A real timer is the behavior under test; no wall-clock duration is asserted.
    result = asyncio.run(
        run_eval(definition, run_timeout_ms=20, concurrency=2, reporters=[reporter])
    )
    assert calls == ["a", "b"]
    assert cancelled == ["a", "b"]
    assert result.summary.stopped_by == "runTimeout"
    assert not result.summary.ok
    assert result.cases[2].reason == "run timed out after 20 ms"
    assert result.checks[0].outcome == "skip"
    assert reporter.events[-1]["type"] == "RunCompleted"
    assert result.reporter_errors == ()
