"""Contribution presence survives the trial/run boundary."""

from __future__ import annotations

import json
from typing import Any

import pytest

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    run_eval,
    scorer,
)
from python.core.tests.support import SPEC, asynctest

FIXTURE = json.loads((SPEC / "fixtures/usage-presence.json").read_text("utf-8"))


@pytest.mark.parametrize("row", FIXTURE["rows"])
@asynctest
async def test_usage_presence(row: dict[str, Any]) -> None:
    def task(step: str, ctx: TrialContext) -> str:
        if step == "task":
            ctx.add_usage(input_tokens=1, cached_input_tokens=1, reasoning_tokens=1, cost=2)
        if step == "zero":
            ctx.add_usage(input_tokens=0)
        if step == "skip":
            ctx.skip("before a call")
        return "ok"

    @scorer(name="pass", version="1")
    def passing(case: EvalCase[str, Any], _: str, ctx: TrialContext) -> ScoreValue:
        if case.input == "scorer":
            ctx.add_usage(input_tokens=1, cached_input_tokens=1, reasoning_tokens=1, cost=2)
        return ScoreValue(1, passed=True)

    result = await run_eval(
        EvalDefinition(
            "presence",
            Dataset(cases=[EvalCase(str(i), step) for i, step in enumerate(row["steps"])]),
            task,
            [passing],
        )
    )
    assert result.summary.usage is not None
    assert result.summary.usage.cost == row["cost"]
    assert result.summary.usage.cached_input_tokens == (
        None if row["cost"] is None else sum(s in ("task", "scorer") for s in row["steps"])
    )
    if "scorerCost" in row:
        assert result.summary.usage_by is not None
        assert result.summary.usage_by.task is not None
        assert result.summary.usage_by.scorers is not None
        assert result.summary.usage_by.task.cost == row["taskCost"]
        assert result.summary.usage_by.scorers.cost == row["scorerCost"]
        assert result.summary.usage_by.task.cached_input_tokens == 1
        assert result.summary.usage_by.task.reasoning_tokens == 1


@asynctest
async def test_atomic_attribution_overflow() -> None:
    mixed = json.loads((SPEC / "fixtures/usage-overflow.json").read_text("utf-8"))["mixedKnownCost"]

    def task(_: str, ctx: TrialContext) -> str:
        ctx.add_usage(input_tokens=1, cost=mixed["taskCost"])
        return "ok"

    @scorer(name="usage", version="1")
    def usage(_: Any, _output: str, ctx: TrialContext) -> ScoreValue:
        ctx.add_usage(output_tokens=1)
        return ScoreValue(1, passed=True)

    result = await run_eval(
        EvalDefinition(
            "atomic attribution",
            Dataset(cases=[EvalCase(id=id, input=id) for id in ("a", "b")]),
            task,
            [usage],
        ),
        token_budget=100,
    )
    assert [c.outcome for c in result.cases] == ["pass", "error"]
    assert result.cases[1].trials[0].usage is None
    assert result.summary.usage is not None
    assert (
        result.summary.usage.input_tokens,
        result.summary.usage.output_tokens,
        result.summary.usage.cost,
    ) == (1, 1, None)
    assert result.summary.usage_by is not None
    assert result.summary.usage_by.task is not None
    assert result.summary.usage_by.scorers is not None
    assert result.summary.usage_by.task.cost == mixed["taskCost"]
    assert (
        result.summary.usage_by.task.input_tokens,
        result.summary.usage_by.task.output_tokens,
    ) == (1, 0)
    assert (
        result.summary.usage_by.scorers.input_tokens,
        result.summary.usage_by.scorers.output_tokens,
    ) == (0, 1)
