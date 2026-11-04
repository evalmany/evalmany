"""Behavior shared with the TypeScript deterministic scorers."""

from __future__ import annotations

import asyncio
import importlib
import inspect
import re
from collections.abc import Awaitable
from typing import Any

import pytest

from trialkit.core import EvalCase, TrialContext


def make(name: str, **options: Any) -> Any:
    return getattr(importlib.import_module("trialkit.scorers"), name)(**options)


def score(scorer: Any, output: Any, expected: Any = None, ctx: TrialContext | None = None) -> Any:
    result = scorer.score(
        EvalCase(id="case-1", input="input", expected=expected),
        output,
        ctx or TrialContext("case-1", 1, lambda *_: None),
    )
    if inspect.isawaitable(result):

        async def resolve(awaitable: Awaitable[Any]) -> Any:
            return await awaitable

        return asyncio.run(resolve(result))
    return result


@pytest.mark.parametrize(
    "case",
    [
        ("exact", {}, {"a": [1, "x", None]}, {"a": [1, "x", None]}, 1, True, "1"),
        (
            "exact",
            {"ignore_case": True, "trim": True},
            {"a": [" HI "]},
            {"a": ["hi"]},
            1,
            True,
            "1",
        ),
        ("exact", {}, True, 1, 0, False, "1"),
        ("includes", {}, "red blue", ["red", "blue", "green", "gold"], 0.5, False, "1"),
        ("includes", {"mode": "any"}, "dog", ["cat", "dog"], 1, True, "1"),
        ("regex", {"pattern": re.compile(r"^\d{3}$")}, "123", None, 1, True, "1"),
        ("numeric", {"tolerance": 0.5}, 10.5, 10, 1, True, "1"),
        ("numeric", {"scale": 10}, 7, 10, 0.7, False, "1"),
        ("set_match", {}, ["a", "b", "x"], ["a", "b"], 0.8, False, "1"),
        (
            "set_match",
            {"metric": "jaccard"},
            ["a", "b", "x"],
            ["a", "b", "c", "d"],
            0.4,
            False,
            "1",
        ),
        ("edit_distance", {"threshold": 0.5}, "a😀", "a😃", 0.5, True, "1"),
        ("edit_distance", {}, "", "", 1, True, "1"),
        (
            "tool_calls",
            {},
            [{"name": "a"}, {"name": "c"}],
            [{"name": "a"}, {"name": "b"}, {"name": "c"}],
            2 / 3,
            False,
            "2",
        ),
        (
            "tool_calls",
            {"order": "any", "args": "subset"},
            [{"name": "f", "args": {"a": 1, "b": 2}}, {"name": "f", "args": {"a": 1}}],
            [{"name": "f", "args": {"a": 1}}, {"name": "f", "args": {"a": 1, "b": 2}}],
            1,
            True,
            "2",
        ),
    ],
)
def test_scorer_cases(case: tuple[Any, ...]) -> None:
    name, options, output, expected, value, passed, version = case
    scorer = make(name, **options)
    result = score(scorer, output, expected)
    assert result.value == pytest.approx(value)
    assert result.passed is passed
    assert scorer.version == version


def test_schema_validates_issues() -> None:
    scorer = make(
        "schema",
        schema={
            "~standard": {"validate": lambda _: {"issues": [{"path": ["age"], "message": "bad"}]}}
        },
    )
    result = score(scorer, {})
    assert not result.passed
    assert "age: bad" in result.reason


def test_tool_calls_prefer_spans_to_output() -> None:
    ctx = TrialContext("case-1", 1, lambda *_: None)
    ctx.span(
        {
            "name": "lookup",
            "spanId": "1",
            "status": "ok",
            "attributes": {
                "gen_ai.operation.name": "execute_tool",
                "gen_ai.tool.name": "lookup",
                "gen_ai.tool.call.arguments": {"id": 42},
            },
        }
    )
    scorer = make(
        "tool_calls",
        expected=[{"name": "lookup", "args": {"id": 42}}],
        output=lambda _: pytest.fail("output picker called"),
    )
    assert score(scorer, "plain answer", ctx=ctx).passed
