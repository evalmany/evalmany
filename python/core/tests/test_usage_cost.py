"""Shared usage and cost contract."""

import json
from pathlib import Path
from typing import Any

import pytest

from python.core.tests.support import MemoryReporter, asynctest, single_case_eval
from trialkit.core import EvalCase, ScoreValue, TrialContext, run_eval, scorer
from trialkit.core.adapter import CaseMarks, EvalTestContext, create_eval_suite, eval_settings

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/usage-aggregation.json").read_text()
)


def add(ctx: TrialContext, values: dict[str, Any]) -> None:
    ctx.add_usage(
        input_tokens=values["inputTokens"],
        output_tokens=values["outputTokens"],
        cached_input_tokens=values["cachedInputTokens"],
        reasoning_tokens=values["reasoningTokens"],
        cost=values["cost"],
    )


@asynctest
async def test_task_and_scorer_usage_in_events() -> None:
    def task(value: str, ctx: TrialContext) -> str:
        add(ctx, FIXTURE["task"])
        return value

    @scorer(name="judge", version="1")
    def judge(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        add(ctx, FIXTURE["scorers"])
        return ScoreValue(1, passed=True)

    reporter = MemoryReporter()
    result = await run_eval(single_case_eval(task, scorers=[judge]), reporters=[reporter])
    trial = next(event for event in reporter.events if event["type"] == "TrialCompleted")
    summary = next(event["summary"] for event in reporter.events if event["type"] == "RunCompleted")
    for event in (trial, summary):
        assert event["usage"] == FIXTURE["total"]
        assert event["usageBy"] == {"task": FIXTURE["task"], "scorers": FIXTURE["scorers"]}
    assert result.summary.usage.cost == FIXTURE["total"]["cost"]


@asynctest
async def test_scorer_usage_in_test_form() -> None:
    def task(value: str, ctx: TrialContext) -> str:
        add(ctx, FIXTURE["task"])
        return value

    @scorer(name="judge", version="1")
    def judge(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        add(ctx, FIXTURE["scorers"])
        ctx.trace_id = "scorer-trace"
        ctx.metric("judge_metric", 4)
        return ScoreValue(1, passed=True)

    reporter = MemoryReporter()
    settings = eval_settings("usage", task=task)
    suite = create_eval_suite(settings, [("one", CaseMarks())], reporters=[reporter])

    async def body(ctx: EvalTestContext) -> None:
        output = await ctx.run("a")
        await ctx.score(judge, output)

    await suite.cases[0].run(body)
    await suite.close()
    trial = next(event for event in reporter.events if event["type"] == "TrialCompleted")
    assert trial["usageBy"] == {"task": FIXTURE["task"], "scorers": FIXTURE["scorers"]}
    assert trial["traceId"] == "scorer-trace"
    assert trial["metrics"] == {"judge_metric": 4}


@pytest.mark.parametrize("name", ["cached_input_tokens", "reasoning_tokens", "cost"])
@asynctest
async def test_rejects_invalid_extra_usage(name: str) -> None:
    def task(value: str, ctx: TrialContext) -> str:
        ctx.add_usage(**{name: -1})
        return value

    result = await run_eval(single_case_eval(task))
    assert result.cases[0].outcome == "error"
    assert "finite and >= 0" in (result.cases[0].reason or "")
