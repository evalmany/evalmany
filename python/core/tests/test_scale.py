"""A large dataset takes time in proportion to its size.

These tests mirror `packages/core/test/scale.test.ts`: executing and skipping cases, and
registering the tests of a suite. Compare CPU time per case (see `growth.py`).
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal

import pytest

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    _run,
    run_eval,
    scorer,
)
from evalmany.core.adapter import create_suite
from python.core.tests.growth import LIMIT, growth


@pytest.fixture(autouse=True)
def every_event_is_valid() -> None:
    """Replaces the fixture of `conftest.py`: it checks each event against the schema in Python,
    which costs more than the work under test, and this file does not test events."""


@scorer(name="any", version="1")
async def passes(case: EvalCase[int, int], output: int, ctx: TrialContext) -> ScoreValue:
    return ScoreValue(1.0, passed=True)


async def echo(number: int) -> int:
    return number


def definition_of(size: int, *, skip: str | None = None) -> EvalDefinition[int, int, int]:
    """An eval of `size` cases that pass, or that are all skipped.

    The task and the scorer are coroutine functions. A plain function runs in a worker thread, and
    the cost of the thread would be most of the cost of a case.
    """
    cases = [EvalCase(id=f"case {number}", input=number, skip=skip) for number in range(size)]
    return EvalDefinition(
        name="scale",
        dataset=Dataset(id="scale", cases=cases),
        task=echo,
        scorers=[passes],
    )


def run_of(size: int, *, skip: str | None) -> Callable[[], None]:
    """A run of `size` cases. It checks the outcome of each."""
    definition = definition_of(size, skip=skip)
    outcome: Literal["skip", "pass"] = "skip" if skip else "pass"

    def run() -> None:
        result = asyncio.run(run_eval(definition))
        assert result.summary.cases[outcome] == size

    return run


def test_run_eval_costs_the_same_for_a_case_that_runs_in_a_large_dataset() -> None:
    ratio = growth(lambda size: run_of(size, skip=None), small=400, large=3_200)

    assert ratio < LIMIT


# A skipped case costs so little that the loop over the cases is most of the work.
def test_run_eval_costs_the_same_for_a_case_that_is_skipped_in_a_large_dataset() -> None:
    ratio = growth(lambda size: run_of(size, skip="on purpose"), small=750, large=6_000)

    assert ratio < LIMIT


@dataclass(slots=True)
class _SkippedDispatch:
    cases: tuple[EvalCase[int, int], ...]
    dispatched: int = 0

    async def _run_case(self, case: EvalCase[int, int]) -> None:
        assert case is self.cases[self.dispatched]
        self.dispatched += 1

    async def finish(self) -> None:
        assert self.dispatched == len(self.cases)


def test_dispatching_skipped_cases_does_not_use_a_quadratic_queue(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def queue_of(size: int) -> Callable[[], None]:
        definition = definition_of(size, skip="on purpose")
        queue = _SkippedDispatch(tuple(definition.dataset.cases))

        async def start(*_args: object, **_kwargs: object) -> _SkippedDispatch:
            queue.dispatched = 0
            return queue

        def dispatch() -> None:
            # Keep the real run_eval worker loop. Registration and case reporting can hide
            # a front-pop queue, so time this loop with an already registered run.
            with monkeypatch.context() as patch:
                patch.setattr(_run, "start_run", start)
                asyncio.run(run_eval(definition))
            assert queue.dispatched == size

        return dispatch

    assert growth(queue_of, small=2_500, large=20_000) < LIMIT


def test_create_suite_costs_the_same_for_a_case_in_a_large_dataset() -> None:
    def suite_of(size: int) -> Callable[[], None]:
        definition = definition_of(size)

        def create() -> None:
            assert len(create_suite(definition).tests) == size

        return create

    assert growth(suite_of, small=750, large=6_000) < LIMIT
