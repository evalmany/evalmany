"""Usage from a plain task output."""

from typing import Any

import pytest

from python.core.tests.support import asynctest, equals
from trialkit.core import Dataset, EvalCase, EvalDefinition, TokenUsage, run_eval, with_usage


@asynctest
async def test_plain_task_usage_stops_the_token_budget() -> None:
    calls: list[str] = []

    def task(value: str) -> str:
        calls.append(value)
        return value

    definition = EvalDefinition(
        name="plain task",
        dataset=Dataset(
            cases=[
                EvalCase(id="a", input="a", expected="a"),
                EvalCase(id="b", input="b", expected="b"),
            ]
        ),
        task=with_usage(task, lambda _: TokenUsage(input_tokens=4, output_tokens=1, cost=0.02)),
        scorers=[equals],
    )
    result = await run_eval(definition, token_budget=5)
    assert calls == ["a"]
    assert result.summary.usage == TokenUsage(input_tokens=4, output_tokens=1, cost=0.02)
    assert result.summary.stopped_by == "tokenBudget"


@pytest.mark.parametrize("selected", [{"input_tokens": 5}, None])
@asynctest
async def test_invalid_usage_picker_result_is_actionable_misuse(selected: Any) -> None:
    result = await run_eval(
        EvalDefinition(
            name="usage shape",
            dataset=Dataset(cases=[EvalCase("a", "right", "right")]),
            task=with_usage(lambda value: value, lambda output: selected),
            scorers=[equals],
        )
    )
    trial = result.cases[0].trials[0]
    assert result.cases[0].outcome == "error"
    assert trial.error_class == "misuse"
    assert trial.error is not None
    assert "with_usage: usage(output)" in trial.error.message
    assert type(selected).__name__ in trial.error.message
    assert "TokenUsage(input_tokens=5)" in trial.error.message
