"""Behavior shared with the TypeScript deterministic scorers."""

from __future__ import annotations

import importlib
import re
from typing import Any

import pytest

from python.scorers.tests.support import context, score


def make(name: str, **options: Any) -> Any:
    return getattr(importlib.import_module("trialkit.scorers"), name)(**options)


@pytest.mark.parametrize(
    "case",
    [
        ("exact", {}, {"a": [1, "x", None]}, {"a": [1, "x", None]}, 1, True, "8"),
        (
            "exact",
            {"ignore_case": True, "trim": True},
            {"a": [" HI "]},
            {"a": ["hi"]},
            1,
            True,
            "8",
        ),
        ("exact", {}, True, 1, 0, False, "8"),
        ("includes", {}, "red blue", ["red", "blue", "green", "gold"], 0.5, False, "6"),
        ("includes", {"mode": "any"}, "dog", ["cat", "dog"], 1, True, "6"),
        ("regex", {"pattern": re.compile(r"^\d{3}$")}, "123", None, 1, True, "2"),
        ("numeric", {"tolerance": 0.5}, 10.5, 10, 1, True, "4"),
        ("numeric", {"scale": 10}, 7, 10, 0.7, False, "4"),
        ("set_match", {}, ["a", "b", "x"], ["a", "b"], 0.8, False, "4"),
        (
            "set_match",
            {"metric": "jaccard"},
            ["a", "b", "x"],
            ["a", "b", "c", "d"],
            0.4,
            False,
            "4",
        ),
        ("edit_distance", {"threshold": 0.5}, "a😀", "a😃", 0.5, True, "5"),
        ("edit_distance", {}, "", "", 1, True, "5"),
        (
            "tool_calls",
            {},
            [{"name": "a"}, {"name": "c"}],
            [{"name": "a"}, {"name": "b"}, {"name": "c"}],
            2 / 3,
            False,
            "9",
        ),
        (
            "tool_calls",
            {"order": "any", "args_match": "subset"},
            [{"name": "f", "args": {"a": 1, "b": 2}}, {"name": "f", "args": {"a": 1}}],
            [{"name": "f", "args": {"a": 1}}, {"name": "f", "args": {"a": 1, "b": 2}}],
            1,
            True,
            "9",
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


@pytest.mark.parametrize("mode", ["all", "any"])
def test_includes_owns_fixed_needles(mode: str) -> None:
    needles = ["pass"]
    scorer = make("includes", expected=needles, mode=mode)
    needles[0] = ""
    needles.append("wrong")
    assert not score(scorer, "wrong").passed
    assert score(scorer, "pass").passed


def test_schema_validates_issues() -> None:
    scorer = make(
        "schema",
        schema=lambda _: {"issues": [{"path": ["age"], "message": "bad"}]},
    )
    result = score(scorer, {})
    assert not result.passed
    assert result.reason is not None
    assert "age: bad" in result.reason


def test_tool_calls_prefer_spans_to_output() -> None:
    ctx = context()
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
