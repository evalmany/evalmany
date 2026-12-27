"""Shared usage and cost contract."""

import json
import threading
from pathlib import Path
from typing import Any

import pytest

from evalmany.core import (
    EvalCase,
    ModelReply,
    ScoreValue,
    TokenUsage,
    TrialContext,
    run_eval,
    scorer,
)
from evalmany.core._usage import UsageCounter
from evalmany.core.adapter import CaseMarks, EvalTestContext, create_eval_suite, eval_settings
from python.core.tests.support import MemoryReporter, asynctest, single_case_eval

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


@pytest.mark.parametrize("source", ["task", "scorers"])
@asynctest
async def test_does_not_merge_incomplete_trial_cost(source: str) -> None:
    spec = Path(__file__).resolve().parents[3] / "spec/fixtures/usage-overflow.json"
    row = json.loads(spec.read_text("utf-8"))["unknownTrialCost"]

    def record(ctx: TrialContext) -> None:
        for call in row["calls"]:
            ctx.add_usage(call.get("inputTokens"), call.get("outputTokens"), cost=call.get("cost"))

    def task(value: str, ctx: TrialContext) -> str:
        if source == "task":
            record(ctx)
        return value

    @scorer(name="judge", version="1")
    def judge(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        if source == "scorers":
            record(ctx)
        return ScoreValue(1, passed=True)

    result = await run_eval(
        single_case_eval(task, scorers=[judge], trials=row["trials"], early_stop=False)
    )
    expected = TokenUsage(row["total"]["inputTokens"], row["total"]["outputTokens"])
    assert [trial.outcome for trial in result.cases[0].trials] == ["pass", "pass"]
    assert result.summary.usage == expected
    if source == "scorers":
        assert result.summary.usage_by is not None
        assert result.summary.usage_by.scorers == expected
    else:
        assert result.summary.usage_by is None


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


@asynctest
async def test_concurrent_scorers_keep_task_and_scorer_usage_separate() -> None:
    # The barrier proves overlap; 120 s is only a scheduling guard.
    barrier = threading.Barrier(2, timeout=120)

    def task(value: str, ctx: TrialContext) -> str:
        ctx.add_usage(input_tokens=5, cost=0.1)
        return value

    class Counting:
        version = "1"

        def __init__(self, name: str) -> None:
            self.name = name

        def score(self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
            barrier.wait()
            for _ in range(50):
                ctx.add_usage(input_tokens=1, output_tokens=2)
            return ScoreValue(1, passed=True)

    reporter = MemoryReporter()
    try:
        result = await run_eval(
            single_case_eval(task, scorers=[Counting("one"), Counting("two")]),
            reporters=[reporter],
            trial_timeout_ms=240_000,
        )
    finally:
        barrier.abort()

    assert result.cases[0].outcome == "pass"
    assert result.cases[0].trials[0].usage == TokenUsage(105, 200)
    assert result.summary.usage == TokenUsage(105, 200)
    assert result.summary.usage_by is not None
    assert result.summary.usage_by.task == TokenUsage(5, 0, cost=0.1)
    assert result.summary.usage_by.scorers == TokenUsage(100, 200)
    for event in reporter.events:
        if event["type"] in ("TrialCompleted", "RunCompleted"):
            fields = event if event["type"] == "TrialCompleted" else event["summary"]
            assert fields["usage"] == {"inputTokens": 105, "outputTokens": 200}
            assert fields["usageBy"] == {
                "task": {"inputTokens": 5, "outputTokens": 0, "cost": 0.1},
                "scorers": {"inputTokens": 100, "outputTokens": 200},
            }


@pytest.mark.parametrize("name", ["cached_input_tokens", "reasoning_tokens", "cost"])
@asynctest
async def test_rejects_invalid_extra_usage(name: str) -> None:
    def task(value: str, ctx: TrialContext) -> str:
        ctx.add_usage(**{name: -1})
        return value

    result = await run_eval(single_case_eval(task))
    assert result.cases[0].outcome == "error"
    assert "finite and >= 0" in (result.cases[0].reason or "")


def test_output_only_reply_stays_unknown_before_usage_counter_zero_fills_it() -> None:
    reply = ModelReply(text="ok", model="m", usage=TokenUsage(output_tokens=4))
    assert reply.usage is not None
    assert reply.usage.input_tokens is None
    assert reply.usage.output_tokens == 4
    counter = UsageCounter()
    counter.add(reply.usage)
    assert counter.snapshot() == TokenUsage(input_tokens=0, output_tokens=4)
    counter.add(TokenUsage(input_tokens=3))
    assert counter.snapshot() == TokenUsage(input_tokens=3, output_tokens=4)
