"""Stagnant model outputs and ancestor-name cycles share their verdicts with TypeScript."""

from __future__ import annotations

import asyncio
import math
from typing import Any

import pytest

from python.scorers.tests.support import context, read_fixture
from trialkit.core import Dataset, EvalCase, EvalDefinition, Span, TrialContext, run_eval
from trialkit.core._errors import is_misuse
from trialkit.scorers import loop_check

FIXTURE = read_fixture("loop-check.json")
OPTIONS = {"maxStagnant": "max_stagnant", "maxRecursion": "max_recursion"}


def _options(options: dict[str, Any]) -> dict[str, Any]:
    return {OPTIONS.get(key, key): value for key, value in options.items()}


@pytest.mark.parametrize("row", FIXTURE["cases"], ids=lambda row: row["name"])
def test_shared_loop_verdicts(row: dict[str, Any]) -> None:
    judge: Any = loop_check(**_options(row["options"]))
    assert judge.version == FIXTURE["version"]
    ctx = context("case")
    for span in row.get("spans", []):
        ctx.span(span)
    if "error" in row:
        with pytest.raises(TypeError, match=row["error"]) as caught:
            judge.score(EvalCase("case", "question"), "forged output is not evidence", ctx)
        assert is_misuse(caught.value)
    else:
        result = judge.score(EvalCase("case", "question"), "forged output is not evidence", ctx)
        assert result.value == int(row["pass"])
        assert result.passed is row["pass"]
        assert result.reason == row["reason"]
        assert result.data == row["data"]


@pytest.mark.parametrize("row", FIXTURE["invalidOptions"])
def test_invalid_options_fail_at_construction(row: dict[str, Any]) -> None:
    with pytest.raises((TypeError, ValueError), match=row["error"]):
        loop_check(**_options(row["options"]))


@pytest.mark.parametrize("limit", [math.nan, math.inf, -math.inf])
def test_non_finite_limits_are_refused(limit: float) -> None:
    with pytest.raises(ValueError, match="must be a finite integer"):
        loop_check(max_stagnant=limit)


def test_unknown_option_and_integral_float() -> None:
    with pytest.raises(TypeError):
        loop_check(max_stagnant=1, extra=True)  # type: ignore[call-arg]
    judge = loop_check(max_stagnant=2.0)
    assert judge.version == "1"


def test_run_classifies_malformed_output_as_error_and_stagnation_as_fail() -> None:
    def chat(span_id: str, text: str) -> Span:
        return {
            "name": "chat",
            "spanId": span_id,
            "attributes": {
                "gen_ai.operation.name": "chat",
                "gen_ai.output.messages": [{"role": "assistant", "content": text}],
            },
            "status": "ok",
        }

    def task(question: str, ctx: TrialContext) -> str:
        if question == "stagnant":
            ctx.span(chat("m1", "Again"))
            ctx.span(chat("m2", "Again"))
        else:
            ctx.span(
                {
                    "name": "chat",
                    "spanId": "m1",
                    "attributes": {
                        "gen_ai.operation.name": "chat",
                        "gen_ai.output.messages": "Again",
                    },
                    "status": "ok",
                }
            )
        return question

    definition = EvalDefinition(
        name="loops",
        dataset=Dataset(cases=[EvalCase(kind, kind) for kind in ("stagnant", "malformed")]),
        task=task,
        scorers=[loop_check(max_stagnant=1)],
    )
    result = asyncio.run(run_eval(definition))
    assert [case.outcome for case in result.cases] == ["fail", "error"]
    score = result.cases[0].trials[0].scores[0]
    assert (score.name, score.version, score.value, score.passed) == ("loop-check", "1", 0, False)
    assert result.cases[1].trials[0].scores == ()
