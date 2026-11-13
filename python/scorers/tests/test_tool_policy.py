"""Recorded tool restrictions share their verdicts with the TypeScript scorer."""

from __future__ import annotations

import asyncio
import json
import math
from pathlib import Path
from typing import Any

import pytest

from trialkit.core import Dataset, EvalCase, EvalDefinition, Span, TrialContext, run_eval
from trialkit.scorers import tool_policy

ROOT = Path(__file__).resolve().parents[3]
FIXTURE = json.loads((ROOT / "spec/fixtures/trajectory-policy.json").read_text(encoding="utf-8"))
OPTIONS = {"maxCalls": "max_calls", "allowRepeated": "allow_repeated"}
MODEL: Span = {
    "name": "chat",
    "spanId": "model",
    "attributes": {"gen_ai.operation.name": "chat"},
    "status": "ok",
}


def _options(options: dict[str, Any]) -> dict[str, Any]:
    return {OPTIONS.get(key, key): value for key, value in options.items()}


def _lookup(span_id: str) -> Span:
    return {
        "name": "lookup",
        "spanId": span_id,
        "attributes": {"gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup"},
        "status": "ok",
    }


@pytest.mark.parametrize("row", FIXTURE["cases"], ids=lambda row: row["name"])
def test_shared_policy_verdicts(row: dict[str, Any]) -> None:
    judge: Any = tool_policy(**_options(row["options"]))
    assert judge.version == FIXTURE["version"]
    ctx = TrialContext("case", 1, lambda *_: None)
    for span in row.get("spans", []):
        ctx.span(span)
    if "error" in row:
        with pytest.raises(TypeError, match=row["error"]):
            judge.score(EvalCase("case", "question"), [{"name": "forged"}], ctx)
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
    ctx = TrialContext("case", 1, lambda *_: None)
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
    ctx = TrialContext("case", 1, lambda *_: None)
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
    ctx = TrialContext("case", 1, lambda *_: None)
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
        "2",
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
    assert (score.name, score.version, score.value, score.passed) == ("tool-policy", "2", 0, False)
    assert result.summary.ok is False
