"""Usage from a plain task output."""

import asyncio
import gc
from types import SimpleNamespace
from typing import Any

import pytest

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    TokenUsage,
    TrialContext,
    _run,
    _trial,
    run_eval,
    with_usage,
)
from python.core.tests.support import asynctest, equals, read_spec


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


@asynctest
async def test_refused_usage_future_does_not_leak_its_error() -> None:
    loop = asyncio.get_running_loop()
    problems: list[dict[str, Any]] = []

    def pick(_: str) -> Any:
        failure = loop.create_future()
        failure.set_exception(ValueError("unused picker result"))
        return failure

    previous = loop.get_exception_handler()
    loop.set_exception_handler(lambda _loop, context: problems.append(context))
    try:
        result = await run_eval(
            EvalDefinition(
                "failed usage future",
                Dataset(cases=[EvalCase("a", "right", "right")]),
                with_usage(lambda value: value, pick),
                [equals],
            )
        )
        trial = result.cases[0].trials[0]
        assert trial.error_class == "misuse"
        assert trial.error is not None
        assert trial.error.message == (
            "with_usage: usage must return a plain value, not an awaitable"
        )
        gc.collect()
        await asyncio.sleep(0)
        assert problems == []
    finally:
        loop.set_exception_handler(previous)


DISPATCH = read_spec("fixtures/test-form-dispatch.json")


@pytest.mark.parametrize("row", DISPATCH["wrappedUsage"])
@asynctest
async def test_dispatches_wrapped_usage_at_actual_entry(
    row: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    now = 0.0
    provider_calls = picker_calls = 0
    clock = SimpleNamespace(perf_counter=lambda: now)
    for module in (_run, _trial):
        monkeypatch.setattr(module, "time", clock)

    async def provider(value: str) -> str:
        nonlocal now, provider_calls
        provider_calls += 1
        now = row["settleMs"] / 1000
        return value

    def pick_usage(_: str) -> TokenUsage:
        nonlocal picker_calls
        picker_calls += 1
        return TokenUsage(input_tokens=2)

    wrapped = with_usage(provider, pick_usage)

    async def task(value: str, ctx: TrialContext) -> str:
        nonlocal now
        await asyncio.sleep(0)
        now = row["entryMs"] / 1000
        return await wrapped(value, ctx)

    result = await run_eval(
        EvalDefinition(
            "wrapped trial dispatch", Dataset(cases=[EvalCase("a", "a", "a")]), task, [equals]
        ),
        trial_timeout_ms=DISPATCH["runTimeoutMs"],
    )
    assert result.cases[0].trials[0].outcome == row["outcome"]
    assert provider_calls == row["providerCalls"]
    assert picker_calls == row["pickerCalls"]
