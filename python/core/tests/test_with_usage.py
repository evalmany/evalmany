"""Usage from a plain task output."""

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
