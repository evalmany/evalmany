"""Tests of the types. `mypy` checks this file: a type error fails it, as `tsc` does for TS tests.

A user writes no generic arguments in the common case. A line with `type: ignore` must be a type
error: with `warn_unused_ignores` (part of `strict`), mypy fails when it is not.
"""

from __future__ import annotations

import asyncio
from typing import Any, Literal, assert_type

from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    Event,
    Scorer,
    ScoreValue,
    TrialContext,
    rate,
    run_eval,
    scorer,
    tag,
)

DATASET = Dataset(id="capitals", cases=[EvalCase(id="france", input="France", expected="FRANCE")])


@scorer(name="same length", version="1")
def same_length(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    passed = len(output) == len(case.expected or "")
    return ScoreValue(1.0 if passed else 0.0, passed)


@scorer(name="slow", version="1")
async def slow_length(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    return ScoreValue(1.0, passed=True)


class AnyScorer:
    """A scorer that takes any types, as a factory of the scorer packages makes it."""

    name = "any"
    version = "1"

    def score(
        self, case: EvalCase[object, object], output: object, ctx: TrialContext
    ) -> ScoreValue:
        return ScoreValue(1.0, case.expected == output)


async def upper(country: str, ctx: TrialContext) -> str:
    return country.upper()


def test_takes_the_types_from_the_dataset_and_an_async_task() -> None:
    definition = EvalDefinition(name="capitals", dataset=DATASET, task=upper, scorers=[same_length])
    assert_type(definition, EvalDefinition[str, str, str])
    assert asyncio.run(run_eval(definition)).summary.ok


def test_takes_the_types_from_a_dataset_that_has_no_id() -> None:
    definition = EvalDefinition(
        name="capitals",
        dataset=Dataset(cases=[EvalCase(id="france", input="France", expected="FRANCE")]),
        task=upper,
        scorers=[same_length],
    )
    assert_type(definition, EvalDefinition[str, str, str])
    assert asyncio.run(run_eval(definition)).dataset_id == "capitals"


def test_takes_the_output_type_from_a_task_that_returns_without_awaiting() -> None:
    def task(country: str, ctx: TrialContext) -> str:
        return country.upper()

    definition = EvalDefinition(name="capitals", dataset=DATASET, task=task, scorers=[same_length])
    assert_type(definition, EvalDefinition[str, str, str])
    assert asyncio.run(run_eval(definition)).summary.ok


def test_takes_the_types_of_a_lambda_from_the_dataset() -> None:
    definition = EvalDefinition(
        name="capitals",
        dataset=DATASET,
        task=lambda country, ctx: country.upper(),
        scorers=[same_length],
    )
    assert_type(definition, EvalDefinition[str, str, str])
    assert asyncio.run(run_eval(definition)).summary.ok


def test_a_scorer_that_takes_any_types_fits_every_eval() -> None:
    definition = EvalDefinition(
        name="capitals", dataset=DATASET, task=upper, scorers=[AnyScorer(), same_length]
    )
    assert asyncio.run(run_eval(definition)).summary.ok


def test_a_scorer_can_be_a_coroutine_function() -> None:
    assert_type(slow_length, Scorer[str, str, str])
    definition = EvalDefinition(name="capitals", dataset=DATASET, task=upper, scorers=[slow_length])
    assert asyncio.run(run_eval(definition)).summary.ok


def test_the_decorator_gives_a_scorer_with_the_types_of_the_function() -> None:
    assert_type(same_length, Scorer[str, str, str])
    assert (same_length.name, same_length.version) == ("same length", "1")


def test_rejects_a_scorer_for_other_types() -> None:
    @scorer(name="numeric", version="1")
    def numeric(case: EvalCase[int, int], output: int, ctx: TrialContext) -> ScoreValue:
        return ScoreValue(1.0, passed=True)

    _: EvalDefinition[str, str, str] = EvalDefinition(
        name="capitals",
        dataset=DATASET,
        task=upper,
        scorers=[numeric],  # type: ignore[list-item]
    )


def test_rejects_a_task_for_other_types() -> None:
    def numbers(value: int, ctx: TrialContext) -> int:
        return value

    _: EvalDefinition[str, str, str] = EvalDefinition(
        name="capitals",
        dataset=DATASET,
        task=numbers,  # type: ignore[arg-type]
        scorers=[same_length],
    )


def test_a_set_check_is_made_from_a_rate_and_a_tag() -> None:
    check = rate("billing", where=tag("billing")).at_least(0.95)
    definition = EvalDefinition(
        name="capitals", dataset=DATASET, task=upper, scorers=[same_length], checks=[check]
    )
    assert definition.checks == [check]


def test_an_event_has_the_type_of_its_kind_after_a_check_of_its_type_key() -> None:
    def outcome_of(event: Event) -> str | None:
        if event["type"] == "CaseCompleted":
            assert_type(
                event["outcome"], Literal["pass", "fail", "error", "skip", "xfail", "xpass"]
            )
            return event["outcome"]
        if event["type"] == "TrialStarted":
            assert_type(event["trial"], int)
        return None

    started: Any = {"type": "TrialStarted", "trial": 1}
    assert outcome_of(started) is None
