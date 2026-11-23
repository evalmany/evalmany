"""Recorded tool restrictions share their verdicts with the TypeScript scorer."""

from __future__ import annotations

import asyncio
import math
from typing import Any

import pytest

from python.scorers.tests.support import context, read_fixture
from trialkit.core import Dataset, EvalCase, EvalDefinition, Span, TrialContext, run_eval
from trialkit.core._errors import is_misuse
from trialkit.scorers import tool_policy

FIXTURE = read_fixture("trajectory-policy.json")
OPTIONS = {
    "maxCalls": "max_calls",
    "allowRepeated": "allow_repeated",
    "maxConsecutive": "max_consecutive",
}
MODEL: Span = {
    "name": "chat",
    "spanId": "model",
    "attributes": {"gen_ai.operation.name": "chat"},
    "status": "ok",
}


def _options(options: dict[str, Any]) -> dict[str, Any]:
    return {OPTIONS.get(key, key): value for key, value in options.items()}


def _lookup(span_id: str, n: int | None = None) -> Span:
    attributes: dict[str, Any] = {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": "lookup",
    }
    if n is not None:
        attributes["gen_ai.tool.call.arguments"] = {"n": n}
    return {"name": "lookup", "spanId": span_id, "attributes": attributes, "status": "ok"}


def _row_spans(row: dict[str, Any]) -> list[Span]:
    """The spans of a row: listed, or `count` calls of `lookup` with arguments `{ n }`."""
    if "generate" not in row:
        return list(row.get("spans", []))
    count, period = row["generate"]["count"], row["generate"].get("period")
    repeat_last = row["generate"].get("repeatLast", False)
    spans = []
    for i in range(count):
        n = i - 1 if repeat_last and i == count - 1 else i if period is None else i % period
        spans.append(_lookup(f"call-{i}", n))
    return spans


@pytest.mark.parametrize("row", FIXTURE["cases"], ids=lambda row: row["name"])
def test_shared_policy_verdicts(row: dict[str, Any]) -> None:
    judge: Any = tool_policy(**_options(row["options"]))
    assert judge.version == FIXTURE["version"]
    ctx = context("case")
    for span in _row_spans(row):
        ctx.span(span)
    if "error" in row:
        # Missing and malformed evidence is misuse, so the trial ends in `error`, not in `fail`.
        with pytest.raises(TypeError, match=row["error"]) as caught:
            judge.score(EvalCase("case", "question"), [{"name": "forged"}], ctx)
        assert is_misuse(caught.value)
    else:
        result = judge.score(EvalCase("case", "question"), [{"name": "forged"}], ctx)
        assert result.value == int(row["pass"])
        assert result.passed is row["pass"]
        assert result.reason == row["reason"]


@pytest.mark.parametrize("row", FIXTURE["invalidOptions"])
def test_invalid_options_fail_at_construction(row: dict[str, Any]) -> None:
    with pytest.raises((TypeError, ValueError), match=OPTIONS.get(row["error"], row["error"])):
        tool_policy(**_options(row["options"]))
    if row.get("type") == "TypeError":
        with pytest.raises(TypeError):
            tool_policy(**_options(row["options"]))


@pytest.mark.parametrize("maximum", [math.nan, math.inf, -math.inf])
def test_maximum_must_be_finite(maximum: float) -> None:
    with pytest.raises((TypeError, ValueError), match="max_calls"):
        tool_policy(max_calls=maximum)


@pytest.mark.parametrize("limit", [math.nan, math.inf, -math.inf])
def test_consecutive_limit_must_be_finite(limit: float) -> None:
    with pytest.raises((TypeError, ValueError), match="max_consecutive"):
        tool_policy(max_consecutive=limit)


def test_consecutive_limit_is_a_restriction_and_integral_float_is_accepted() -> None:
    with pytest.raises(TypeError, match="at least one restriction"):
        tool_policy(max_consecutive=None)
    judge: Any = tool_policy(max_consecutive=1.0, max_calls=None)
    assert judge.version == "3"
    ctx = context("case")
    ctx.span(_lookup("first", 1))
    ctx.span(_lookup("second", 1))
    result = judge.score(EvalCase("case", "question"), None, ctx)
    assert result.passed is False
    assert result.reason == (
        'calls 1-2 repeat tool "lookup" with identical arguments 2 times in a row (maximum 1)'
    )


@pytest.mark.parametrize(
    "options",
    [
        {"name": None, "max_calls": 1},
        {"forbidden": [None]},
        {"max_calls": 1, "allow_repeated": None},
        {"max_calls": 1, "forbidden": None},
    ],
)
def test_invalid_names_and_types(options: dict[str, Any]) -> None:
    with pytest.raises(TypeError):
        tool_policy(**options)


def test_forbidden_snapshot_and_integral_float_limit() -> None:
    forbidden = ["lookup"]
    judge: Any = tool_policy(name="safe-tools", forbidden=forbidden, max_calls=1.0)
    forbidden.clear()
    ctx = context("case")
    ctx.span(_lookup("tool"))
    result = judge.score(EvalCase("case", "question"), None, ctx)
    assert judge.name == "safe-tools"
    assert result.value == 0
    assert result.passed is False
    assert result.reason == 'call 1: forbidden tool "lookup"'


def test_allowed_snapshot_and_tuple() -> None:
    allowed = ["lookup"]
    judge: Any = tool_policy(allowed=allowed)
    allowed[:] = ["delete"]
    ctx = context("case")
    ctx.span(_lookup("tool"))
    result = judge.score(EvalCase("case", "question"), None, ctx)
    assert (result.value, result.passed, result.reason) == (1, True, "allowed 1 tool calls")

    empty: list[str] = []
    deny_all: Any = tool_policy(allowed=empty)
    empty.append("lookup")
    result = deny_all.score(EvalCase("case", "question"), None, ctx)
    assert (result.value, result.passed, result.reason) == (
        0,
        False,
        'call 1: tool "lookup" is not allowed',
    )

    from_tuple: Any = tool_policy(allowed=("lookup",))
    assert from_tuple.score(EvalCase("case", "question"), None, ctx).passed is True


def test_none_allowlist_is_omitted() -> None:
    with pytest.raises(TypeError, match="at least one restriction"):
        tool_policy(allowed=None)
    judge: Any = tool_policy(allowed=None, max_calls=1)
    ctx = context("case")
    ctx.span(_lookup("tool"))
    assert judge.score(EvalCase("case", "question"), None, ctx).passed is True


def test_inferred_run_classifies_allowlist_violations_as_failures() -> None:
    def task(input: dict[str, str], ctx: TrialContext) -> str:
        if input["kind"] == "model":
            ctx.span(MODEL)
        if input["kind"] == "tool":
            ctx.span(_lookup("tool"))
        if input["kind"] == "invalid":
            ctx.span(
                {
                    "name": "unnamed",
                    "spanId": "tool",
                    "attributes": {"gen_ai.operation.name": "execute_tool"},
                    "status": "ok",
                }
            )
        return input["kind"]

    definition = EvalDefinition(
        name="allowlist-policy",
        dataset=Dataset(
            cases=[
                EvalCase(kind, {"kind": kind}) for kind in ("missing", "model", "tool", "invalid")
            ],
        ),
        task=task,
        scorers=[tool_policy(allowed=[])],
    )
    result = asyncio.run(run_eval(definition))
    assert [case.outcome for case in result.cases] == ["error", "pass", "fail", "error"]
    score = result.cases[2].trials[0].scores[0]
    assert (score.name, score.version, score.value, score.passed, score.reason) == (
        "tool-policy",
        "3",
        0,
        False,
        'call 1: tool "lookup" is not allowed',
    )
    assert result.cases[3].trials[0].scores == ()


def test_inferred_run_distinguishes_missing_evidence_and_policy_failure() -> None:
    def task(input: dict[str, str], ctx: TrialContext) -> int:
        if input["kind"] == "model":
            ctx.span(MODEL)
        if input["kind"] == "tool":
            ctx.span(_lookup("tool"))
        if input["kind"] == "invalid":
            ctx.span(
                {
                    "name": "unnamed",
                    "spanId": "tool",
                    "attributes": {"gen_ai.operation.name": "execute_tool"},
                    "status": "ok",
                }
            )
        return 7

    definition = EvalDefinition(
        name="agent-policy",
        dataset=Dataset(
            cases=[
                EvalCase(kind, {"kind": kind}, {"reference": "unused"})
                for kind in ("missing", "model", "tool", "invalid")
            ]
        ),
        task=task,
        scorers=[tool_policy(forbidden=["lookup"])],
    )
    result = asyncio.run(run_eval(definition))
    assert [case.outcome for case in result.cases] == ["error", "pass", "fail", "error"]
    assert result.cases[0].trials[0].scores == ()
    assert result.cases[3].trials[0].scores == ()
    score = result.cases[2].trials[0].scores[0]
    assert (score.name, score.version, score.value, score.passed) == ("tool-policy", "3", 0, False)
    assert result.summary.ok is False
