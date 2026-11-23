"""Scorer validation, pickers, span priority and end-to-end error classification."""

from __future__ import annotations

import asyncio
import inspect
import math
import re
from typing import Any, Literal, cast

import pytest

from python.scorers.tests.support import context, score_case
from trialkit.core import Dataset, EvalCase, EvalDefinition, run_eval
from trialkit.core._errors import is_misuse
from trialkit.scorers import (
    edit_distance,
    exact,
    includes,
    numeric,
    regex,
    schema,
    set_match,
    tool_calls,
)


def test_expected_pickers_validate_early_and_classify_dataset_errors() -> None:
    with pytest.raises(TypeError):
        includes(expected="")
    with pytest.raises(TypeError):
        numeric(expected="three")
    calls: list[Any] = []
    scorer = numeric(expected=lambda value: calls.append(value))
    with pytest.raises(TypeError) as caught:
        scorer.score(EvalCase("c", "input"), 1, context())
    assert is_misuse(caught.value)
    assert calls == []
    with pytest.raises(TypeError) as caught:
        numeric().score(EvalCase("c", "input", "bad"), 1, context())
    assert is_misuse(caught.value)


def test_picker_options_and_fixed_expected_null() -> None:
    assert score_case(exact(expected=None), EvalCase("c", "q"), None, context()).passed
    scorer = exact(
        output=lambda output: output["text"],
        expected=lambda expected: expected["text"],
        ignore_case=True,
        trim=True,
    )
    assert score_case(
        scorer, EvalCase("c", "q", {"text": "hi"}), {"text": " HI "}, context()
    ).passed


@pytest.mark.parametrize(
    "factory",
    [
        lambda: includes(mode=cast(Any, "none")),
        lambda: numeric(tolerance=-1),
        lambda: numeric(scale=0),
        lambda: numeric(scale=math.inf),
        lambda: set_match(metric=cast(Any, "constructor")),
        lambda: set_match(threshold=1.1),
        lambda: edit_distance(threshold=math.nan),
        lambda: tool_calls(order=cast(Any, "bad")),
        lambda: tool_calls(args_match=cast(Any, "bad")),
        lambda: tool_calls(order="any", expected=[]),
        lambda: regex(pattern=cast(Any, "x")),
        lambda: schema(schema=cast(Any, {})),
    ],
)
def test_bad_options_fail_at_creation(factory: Any) -> None:
    with pytest.raises((TypeError, ValueError)):
        factory()


@pytest.mark.parametrize(
    ("metric", "value"), [("precision", 2 / 3), ("recall", 0.5), ("f1", 4 / 7), ("jaccard", 0.4)]
)
def test_set_metrics(metric: Literal["f1", "jaccard", "precision", "recall"], value: float) -> None:
    result = score_case(
        set_match(metric=metric),
        EvalCase("c", "q", ["a", "b", "c", "d"]),
        ["a", "b", "x"],
        context(),
    )
    assert result.value == pytest.approx(value)
    assert score_case(set_match(metric=metric), EvalCase("c", "q", []), [], context()).value == 1
    assert score_case(set_match(metric=metric), EvalCase("c", "q", ["a"]), [], context()).value == 0


def test_repeated_regex_and_unicode_distance() -> None:
    pattern = re.compile("ab")
    scorer = regex(pattern=pattern)
    assert all(score_case(scorer, EvalCase("c", "q"), "xabx", context()).passed for _ in range(3))
    assert score_case(
        edit_distance(), EvalCase("c", "q", "naive"), "naïve", context()
    ).value == pytest.approx(0.8)
    with pytest.raises(ValueError, match="10000 code points"):
        score_case(edit_distance(), EvalCase("c", "q", ""), "😀" * 10001, context())


def test_tool_calls_modes_and_no_fallback_with_non_tool_span() -> None:
    want = [{"name": "a"}, {"name": "b"}]
    actual = [{"name": "noise"}, {"name": "a"}, {"name": "b"}]
    assert score_case(
        tool_calls(order="in_order", expected=want), EvalCase("c", "q"), actual, context()
    ).passed
    assert score_case(
        tool_calls(order="any", expected=want), EvalCase("c", "q"), actual[::-1], context()
    ).passed
    assert not score_case(tool_calls(expected=want), EvalCase("c", "q"), actual, context()).passed
    ctx = context()
    ctx.span(
        {
            "name": "chat",
            "spanId": "1",
            "attributes": {"gen_ai.operation.name": "chat"},
            "status": "ok",
        }
    )
    assert score_case(tool_calls(expected=[]), EvalCase("c", "q"), actual, ctx).passed


def test_async_schema_validator() -> None:
    async def validate(value: Any) -> dict[str, Any]:
        return {"value": value} if value else {"issues": [{"message": "empty"}]}

    scorer = schema(schema=validate)
    case: EvalCase[Any, Any] = EvalCase("c", "q")

    async def score_once() -> Any:
        pending = scorer.score(case, "", context())
        assert inspect.isawaitable(pending)
        return await pending

    result = asyncio.run(score_once())
    assert not result.passed
    assert result.reason is not None
    assert "empty" in result.reason


def test_core_validator_distinguishes_bad_expected_and_bad_output() -> None:
    async def run(expected: Any, output: Any) -> str:
        result = await run_eval(
            EvalDefinition(
                name="e",
                dataset=Dataset(cases=[EvalCase("c", "q", expected)]),
                task=lambda _: output,
                scorers=[numeric()],
            )
        )
        return result.cases[0].trials[0].outcome

    assert asyncio.run(run("bad", 1)) == "error"
    assert asyncio.run(run(1, "bad")) == "fail"
