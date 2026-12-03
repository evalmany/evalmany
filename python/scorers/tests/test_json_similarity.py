"""Shared partial credit, errors and bounded paths for JSON similarity."""

from __future__ import annotations

import asyncio
import math
import re
from typing import Any

import pytest

from python.scorers.tests.support import read_fixture, score
from trialkit.core import Dataset, EvalCase, EvalDefinition, run_eval
from trialkit.scorers import json_similarity


@pytest.mark.parametrize("row", read_fixture("json-similarity.json"), ids=lambda row: row["why"])
def test_shared_json_similarities(row: dict[str, Any]) -> None:
    result = score(json_similarity(), row["output"], row["expected"])
    assert result.value == pytest.approx(row["value"], abs=1e-15)
    assert result.passed is row.get("pass", row["value"] >= 0.8)
    assert result.reason is not None
    assert re.findall(r'"([^"]*)" =', result.reason) == row["paths"]
    if row.get("pass") and row["value"] < 0.8:
        assert "within rounding" in result.reason


def test_inferred_definition_pickers_and_fixed_null() -> None:
    definition = EvalDefinition(
        name="typed JSON",
        dataset=Dataset(cases=[EvalCase("a", 2, {"fields": {"n": 2}})]),
        task=lambda n: {"answer": {"n": n}},
        scorers=[
            json_similarity(
                output=lambda output: output["answer"], expected=lambda expected: expected["fields"]
            )
        ],
    )
    assert asyncio.run(run_eval(definition)).summary.ok
    assert score(json_similarity(expected=None), None).value == 1
    assert score(json_similarity(expected=None, threshold=0), output=False).passed
    with pytest.raises(TypeError, match="no expected value"):
        score(json_similarity(), None)
    assert score(json_similarity(), (1, 2), [1, 2]).value == 1


def test_non_json_data_is_misuse_even_in_unmatched_branches() -> None:
    cyclic: list[Any] = []
    cyclic.append(cyclic)
    invalid_values = [
        math.nan,
        math.inf,
        10**400,
        "\ud800",
        {3: 1},
        {"\ud800": 1},
        cyclic,
        object(),
        lambda: 1,
    ]
    for invalid in invalid_values:
        with pytest.raises((TypeError, ValueError)):
            json_similarity(expected={"invalid": invalid})
        with pytest.raises((TypeError, ValueError)):
            score(json_similarity(), {"invalid": invalid}, {})
    definition = EvalDefinition(
        name="invalid JSON output",
        dataset=Dataset(cases=[EvalCase("a", 1, {})]),
        task=lambda n: {"unmatched": math.nan},
        scorers=[json_similarity()],
    )
    trial = asyncio.run(run_eval(definition)).cases[0].trials[0]
    assert (trial.outcome, trial.error_class, trial.scores) == ("error", "misuse", ())


def test_non_plain_objects_do_not_run_serialization_or_description_hooks() -> None:
    calls: list[str] = []

    class NonJson:
        def __json__(self) -> str:
            calls.append("__json__")
            return "converted"

        def __repr__(self) -> str:
            calls.append("__repr__")
            return "converted"

    invalid = NonJson()
    with pytest.raises(TypeError, match="plain JSON"):
        json_similarity(expected=invalid)
    with pytest.raises(TypeError, match="plain JSON"):
        score(json_similarity(), invalid, [])
    assert calls == []


def test_depth_node_text_and_edit_work_limits() -> None:
    deep: Any = 0
    for _ in range(64):
        deep = [deep]
    assert score(json_similarity(), deep, deep).value == 1
    with pytest.raises(ValueError, match="64 container levels"):
        json_similarity(expected=[deep])
    json_similarity(expected=[None] * 9_999)
    with pytest.raises(ValueError, match="10000 nodes"):
        json_similarity(expected=[None] * 10_000)
    text = "😀" * 10_000
    json_similarity(expected=[text] * 5)
    with pytest.raises(ValueError, match="100000"):
        json_similarity(expected=[text] * 5 + ["a"])
    with pytest.raises(ValueError, match="10000 code points"):
        json_similarity(expected=text + "x")
    with pytest.raises((ValueError, TypeError), match="key"):
        json_similarity(expected={"a" * 10001: 1})
    assert score(json_similarity(), text, text).value == 1
    with pytest.raises(ValueError, match="2000000"):
        score(json_similarity(), "a" * 1500, "b" * 1500)


def test_bounded_path_and_fixed_snapshot() -> None:
    with pytest.raises(TypeError, match=r'name.*""'):
        json_similarity(name="")
    with pytest.raises(ValueError, match=r"threshold.*Infinity"):
        json_similarity(threshold=math.inf)
    with pytest.raises(TypeError, match=r'output.*"field"'):
        json_similarity(output="field")  # type: ignore[arg-type]
    expected = {"x": 1}
    fixed = json_similarity(expected=expected)
    expected["x"] = 2
    assert score(fixed, {"x": 1}).value == 1
    result = score(json_similarity(), {"x" * 1000: None}, {})
    assert result.reason is not None
    assert f'"$/{"x" * 78}…" = 0' in result.reason
    assert "x" * 79 not in result.reason
