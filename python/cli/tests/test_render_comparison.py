"""Tests of the text, Markdown and JSON that `trialkit compare` writes (`_render/comparison.py`).

The cases are the shared fixtures of `spec/fixtures/cli/comparison-cases.json` and the files that
the TypeScript command line wrote for them (`packages/cli/test/comparison-fixtures.test.ts` reads
the same files), so each case pins a byte-identical result: each sentence and table, ties in
rounding, empty lists, and the width of text in UTF-16 units. `spec/cli.md` describes the file.
`spec/fixtures/cli/` also holds one realistic comparison. This file adds what only Python needs:
a format that is not known, and a model that rendering must leave as it is.
"""

from __future__ import annotations

import copy
import json
import re
from collections.abc import Callable
from pathlib import Path
from typing import Any, Literal

import pytest

from python.core.tests.growth import LIMIT, growth
from trialkit.cli._history.read import read_history
from trialkit.cli._model.compare import compare_runs
from trialkit.cli._model.types import (
    CompareOptions,
    Comparison,
    EvalComparison,
    GateRule,
    NotCompared,
)
from trialkit.cli._render.comparison import (
    failure_text,
    ids_text,
    not_compared_text,
    render_comparison,
)

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
CASES = json.loads((ROOT / "comparison-cases.json").read_text(encoding="utf-8"))

RENDERS = [
    pytest.param(
        row["model"],
        row["format"],
        (ROOT / row["expected"]).read_text(encoding="utf-8"),
        id=row["name"],
    )
    for row in CASES["renders"]
]
REGRESSIONS = [
    pytest.param(row["evaluation"], row["gate"], row["expected"], id=row["name"])
    for row in CASES["regressionTexts"]
]
NOT_COMPARED = [
    pytest.param(row["series"], row["expected"], id=row["name"])
    for row in CASES["notComparedTexts"]
]
IDS = [pytest.param(row["ids"], row["expected"], id=row["name"]) for row in CASES["idsTexts"]]
MODEL = next(row["model"] for row in CASES["renders"] if row["name"] == "regressed")


@pytest.mark.parametrize(("model", "format", "expected"), RENDERS)
def test_render_comparison_writes_what_the_typescript_command_line_writes(
    model: Comparison, format: str, expected: str
) -> None:
    assert render_comparison(model, format) == expected


@pytest.mark.parametrize(("evaluation", "gate", "expected"), REGRESSIONS)
def test_regression_text_names_each_reason(
    evaluation: EvalComparison, gate: GateRule, expected: str
) -> None:
    assert failure_text(evaluation, gate) == expected


def test_coverage_reasons_partition_cases_in_linear_work_without_reordering() -> None:
    row = next(row for row in CASES["regressionTexts"] if row["name"] == "removed-and-lost")
    evaluation: EvalComparison = row["evaluation"]
    gate: GateRule = row["gate"]
    failure = evaluation["failure"]
    assert failure is not None

    def comparison_of(size: int) -> Callable[[], None]:
        absent = [f"removed-{index}" for index in range(size, 0, -1)]
        lost = [f"lost-{index}" for index in range(size, 0, -1)]
        removed = [case_id for pair in zip(absent, lost, strict=True) for case_id in pair]
        comparison: EvalComparison = {
            **evaluation,
            "failure": {**failure, "removed": removed},
            "cases": {**evaluation["cases"], "onlyBase": absent[::-1]},
        }
        expected = (
            f"{size} cases tagged regression removed ({ids_text(absent)}); "
            f"{size} cases tagged regression lost their verdict ({ids_text(lost)})"
        )

        def render() -> None:
            assert failure_text(comparison, gate) == expected

        return render

    assert growth(comparison_of, small=500, large=4_000) < LIMIT


@pytest.mark.parametrize(("series", "expected"), NOT_COMPARED)
def test_not_compared_text_names_each_problem(series: NotCompared, expected: str) -> None:
    assert not_compared_text(series) == expected


@pytest.mark.parametrize(("ids", "expected"), IDS)
def test_ids_text_lists_five_ids_and_counts_the_rest(ids: list[str], expected: str) -> None:
    assert ids_text(ids) == expected


def test_the_default_format_is_text() -> None:
    assert render_comparison(MODEL) == render_comparison(MODEL, "text")


@pytest.mark.parametrize("format", ["html", "TEXT", "", None, 1])
def test_a_format_that_it_cannot_write_is_rejected(format: Any) -> None:
    shown = {"html": '"html"', "TEXT": '"TEXT"', "": '""', None: "null", 1: "1"}[format]
    expected = f'render_comparison: format must be "text", "markdown" or "json", got {shown}'
    with pytest.raises(ValueError, match=re.escape(expected)):
        render_comparison(MODEL, format)


@pytest.mark.parametrize(("model", "format", "_expected"), RENDERS)
def test_rendering_does_not_change_the_comparison(
    model: Comparison, format: str, _expected: str
) -> None:
    before = copy.deepcopy(model)
    render_comparison(model, format)
    assert before == model


@pytest.mark.parametrize(
    ("flips", "kind", "show_note"),
    [("none", "regression", True), ("all", "flipped", False)],
)
@pytest.mark.parametrize("format", ["text", "markdown"])
def test_flip_note_uses_rule_not_display_kind(
    flips: Literal["all", "none"], kind: str, *, show_note: bool, format: str
) -> None:
    before = read_history([str(ROOT / "histories/flip-notes/base.jsonl")])
    after = read_history([str(ROOT / "histories/flip-notes/head.jsonl")])
    model = compare_runs(before["runs"], after["runs"], CompareOptions(gate_flips=flips))
    model["evals"][0]["flips"][0]["kind"] = kind
    note = "A flip that no --gate-flips tag covers does not fail the gate."
    assert (note in render_comparison(model, format)) is show_note
