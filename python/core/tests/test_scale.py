"""A large dataset takes time in proportion to its size.

The TypeScript core had two quadratic loops (`runEval` took each case with `shift()`, and `it.for`
looked for a duplicate name in every test), and `packages/core/test/scale.test.ts` keeps them out.
The Python core has no such loop today, and a loop over `dataset.cases` for each case would pass
every other test. Each test here runs the same number of cases twice: in many small datasets, and
in a few large ones. It compares the CPU time of the two (see `growth.py`).
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Literal

import pytest

from python.core.tests.growth import LIMIT, growth
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    run_eval,
    scorer,
)
from trialkit.core.adapter import create_suite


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
    ratio = growth(lambda size: run_of(size, skip=None), small=1_000, large=8_000, total=8_000)

    assert ratio < LIMIT


# A skipped case costs so little that the loop over the cases is most of the work.
def test_run_eval_costs_the_same_for_a_case_that_is_skipped_in_a_large_dataset() -> None:
    ratio = growth(
        lambda size: run_of(size, skip="on purpose"), small=2_500, large=20_000, total=40_000
    )

    assert ratio < LIMIT


def test_create_suite_costs_the_same_for_a_case_in_a_large_dataset() -> None:
    def suite_of(size: int) -> Callable[[], None]:
        definition = definition_of(size)

        def create() -> None:
            assert len(create_suite(definition).tests) == size

        return create

    assert growth(suite_of, small=2_500, large=20_000, total=40_000) < LIMIT
