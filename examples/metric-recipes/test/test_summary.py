"""The rates and the lines that a command prints for a recipe.

`class-rates.json` of the spec pins them for both languages: the numbers to 1e-12 and the text
exactly.
"""

from __future__ import annotations

import math
from typing import Any

import pytest
from calibrate import class_rates, classes_of, summary_lines
from recipes import recipe_of
from support import read_spec

from trialkit.core import wilson

ROWS: list[dict[str, Any]] = read_spec("metric-recipes/class-rates.json")["rows"]
NAMED = [pytest.param(row, id=row["name"]) for row in ROWS]


def close(found: float | None, expected: float | None) -> None:
    if expected is None:
        assert found is None
    else:
        assert found == pytest.approx(expected, abs=1e-12)


@pytest.mark.parametrize("row", NAMED)
def test_the_rates_come_from_the_confusion_of_a_report(row: dict[str, Any]) -> None:
    report = row["report"]
    rates, balanced = class_rates(report["confusion"], classes_of(recipe_of(report["id"])))
    assert [rate.name for rate in rates] == [expected["name"] for expected in row["classes"]]
    for rate, expected in zip(rates, row["classes"], strict=True):
        assert (rate.hits, rate.total) == (expected["hits"], expected["total"])
        close(rate.rate, expected["rate"])
        close(rate.low, expected["low"])
        close(rate.high, expected["high"])
    if row["balanced"] is None:
        assert balanced is None
    else:
        assert balanced is not None
        close(balanced.rate, row["balanced"]["rate"])
        close(balanced.low, row["balanced"]["low"])
        close(balanced.high, row["balanced"]["high"])


def test_the_balanced_accuracy_is_the_mean_of_two_rates_with_their_wilson_intervals_joined() -> (
    None
):
    # 8 of 10 human passes and 9 of 10 human failures are found by the judge.
    rates, balanced = class_rates(
        {"true": {"true": 8, "false": 2}, "false": {"true": 1, "false": 9}},
        classes_of(recipe_of("faithfulness")),
    )
    assert [(rate.name, rate.rate) for rate in rates] == [("TPR", 0.8), ("TNR", 0.9)]
    pass_interval, fail_interval = wilson(8, 10), wilson(9, 10)
    assert balanced is not None
    assert balanced.rate == pytest.approx(0.85, abs=1e-12)
    low = 0.85 - math.sqrt((0.8 - pass_interval.low) ** 2 + (0.9 - fail_interval.low) ** 2) / 2
    high = 0.85 + math.sqrt((pass_interval.high - 0.8) ** 2 + (fail_interval.high - 0.9) ** 2) / 2
    assert balanced.low == pytest.approx(low, abs=1e-12)
    assert balanced.high == pytest.approx(high, abs=1e-12)


def test_the_classes_of_a_verdict_recipe_are_tpr_and_tnr_and_those_of_another_are_its_labels() -> (
    None
):
    assert classes_of(recipe_of("faithfulness")) == [("TPR", "true"), ("TNR", "false")]
    assert [name for name, _key in classes_of(recipe_of("preference"))] == [
        "candidate",
        "baseline",
        "tie",
    ]


@pytest.mark.parametrize("row", NAMED)
def test_the_lines_of_the_summary_of_a_recipe(row: dict[str, Any]) -> None:
    assert summary_lines(row["report"]) == row["lines"]


def test_a_tie_at_the_third_decimal_rounds_half_up_where_format_rounds_half_to_even() -> None:
    tie = next(row for row in ROWS if row["name"].startswith("rates that tie"))
    assert "TPR 0.313 (" in tie["lines"][1]
    assert "TNR 0.063 (" in tie["lines"][1]
    assert format(5 / 16, ".3f") == "0.312"
