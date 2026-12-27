"""Stagnant model outputs and ancestor-name cycles share their verdicts with TypeScript."""

from __future__ import annotations

import asyncio
import math
import time
from typing import Any, cast

import pytest

from evalmany.core import Dataset, EvalCase, EvalDefinition, Span, TrialContext, run_eval
from evalmany.core._errors import is_misuse
from evalmany.scorers import loop_check
from python.scorers.tests.support import context, read_fixture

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

        def task(_: str, trial: TrialContext) -> str:
            for span in row.get("spans", []):
                trial.span(span)
            return ""

        run = asyncio.run(
            run_eval(
                EvalDefinition(
                    name="bad-loop-evidence",
                    dataset=Dataset(cases=[EvalCase("c", "")]),
                    task=task,
                    scorers=[judge],
                )
            )
        )
        assert run.cases[0].outcome == "error"
        assert run.cases[0].trials[0].scores == ()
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


def test_ancestor_name_work_is_linear() -> None:
    from evalmany.scorers._loop_check import _recursion

    reads = 0

    class CountedSpan(dict[str, Any]):
        def get(self, key: Any, default: Any = None) -> Any:
            nonlocal reads
            if key == "parentSpanId":
                reads += 1
            return super().get(key, default)

    work: list[int] = []
    for size in (16, 64):
        elapsed: list[int] = []
        for _ in range(3):
            reads = 0
            spans = [
                cast(
                    Span,
                    CountedSpan(
                        name="agent",
                        spanId=str(index),
                        status="ok",
                        attributes={},
                        **({} if index == 0 else {"parentSpanId": str(index - 1)}),
                    ),
                )
                for index in range(size)
            ]
            start = time.perf_counter_ns()
            finding, reason = _recursion("loop-check", spans, 1)
            elapsed.append(time.perf_counter_ns() - start)
            assert finding["count"] == 2
            assert finding["spanId"] == "1"
            assert finding["spanIds"] == ["1", "0"]
            assert reason is not None
        work.append(reads)
        print(f"spans={size} parent_reads={reads} best_elapsed_ns={min(elapsed)}")
    assert work[1] <= work[0] * 8


def test_forest_diagnostics_and_record_order() -> None:
    from evalmany.scorers._loop_check import _recursion

    def span(span_id: str, parent: str | None = None) -> Span:
        result: Span = {"name": "agent", "spanId": span_id, "attributes": {}, "status": "ok"}
        if parent is not None:
            result["parentSpanId"] = parent
        return result

    for spans, message in (
        ([span("a"), span("a")], 'spanId "a" is not unique'),
        ([span("a", "missing")], 'parentSpanId "missing" does not name a recorded span'),
        ([span("a", "b"), span("b", "a")], 'span "a" is in a parent cycle'),
    ):
        with pytest.raises(TypeError, match=message) as caught:
            _recursion("loop-check", spans, 1)
        assert is_misuse(caught.value)
    result, _ = _recursion(
        "loop-check",
        [
            span("later-child", "middle"),
            span("first-child", "root"),
            span("root"),
            span("middle", "root"),
        ],
        1,
    )
    assert result["spanId"] == "later-child"
    assert result["count"] == 3
    assert result["spanIds"] == ["later-child", "middle", "root"]
