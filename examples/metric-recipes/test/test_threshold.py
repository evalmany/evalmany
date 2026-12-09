from __future__ import annotations

import copy
import json
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
from support import read_spec
from threshold import GRID, pick_threshold, threshold_lines

SPEC = read_spec("metric-recipes/threshold-pick.json")
SCRIPT = Path(__file__).resolve().parents[1] / "threshold.py"


def report_of(
    passes: list[list[float]], fails: list[list[float]], items: str = "sentences"
) -> dict[str, Any]:
    """A development report of one recipe: each case lists the yes probability of each check."""
    rows = [(True, yes) for yes in passes] + [(False, yes) for yes in fails]
    return {
        "split": "development",
        "complete": True,
        "settings": {"items": items},
        "reports": [
            {
                "id": "faithfulness",
                "results": [
                    {"caseId": f"case-{i}", "human": human} for i, (human, _) in enumerate(rows)
                ],
                "decisionResults": [
                    {
                        "caseId": f"case-{i}",
                        "questions": [
                            {"name": f"q{check + 1}", "probabilities": {"yes": value}}
                            for check, value in enumerate(yes)
                        ],
                    }
                    for i, (_, yes) in enumerate(rows)
                ],
            }
        ],
    }


def test_sweeps_005_to_100_in_steps_of_005_as_decimal_literals() -> None:
    assert list(GRID) == [
        0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5,
        0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95, 1,
    ]  # fmt: skip


@pytest.mark.parametrize("row", SPEC["cases"], ids=lambda row: row["name"])
def test_sweep_and_pick_of_the_shared_fixture(row: dict[str, Any]) -> None:
    result = pick_threshold(report_of(row["passes"], row["fails"], row["items"]))
    expected = row["expected"]
    assert result["id"] == "faithfulness"
    for key in ("cases", "passes", "fails", "picked", "balanced"):
        assert result[key] == expected[key]
    assert [
        [step["threshold"], step["truePasses"], step["trueFails"]] for step in result["sweep"]
    ] == expected["sweep"]


def test_prints_the_sweep_and_the_pick() -> None:
    row = next(row for row in SPEC["cases"] if row["name"] == SPEC["printed"]["case"])
    lines = threshold_lines(pick_threshold(report_of(row["passes"], row["fails"], row["items"])))
    assert lines == SPEC["printed"]["lines"]


def test_takes_a_report_with_no_settings_items_as_sentences_the_default() -> None:
    row = SPEC["cases"][0]
    named = report_of(row["passes"], row["fails"], "sentences")
    assert pick_threshold({**named, "settings": {}}) == pick_threshold(named)
    with pytest.raises(ValueError, match=r'settings.items "sentences" \(the default\)'):
        pick_threshold(report_of(row["passes"], row["fails"], "claims"))


@pytest.mark.parametrize("row", SPEC["refusals"], ids=lambda row: row["name"])
def test_refuses_what_the_shared_fixture_lists(row: dict[str, Any]) -> None:
    with pytest.raises((ValueError, TypeError)) as caught:
        pick_threshold(row["report"], row.get("recipe"))
    assert str(caught.value) == row["message"]


def test_names_a_recipe_of_a_report_that_holds_several() -> None:
    report = report_of([[0.9]], [[0.1]])
    other = copy.deepcopy(report["reports"][0])
    other["id"] = "answer-relevance"
    report["reports"].insert(0, other)
    assert pick_threshold(report, "faithfulness")["id"] == "faithfulness"


def test_runs_as_a_command_that_prints_the_pick_and_writes_nothing(tmp_path: Path) -> None:
    path = tmp_path / "development.json"
    printed = next(row for row in SPEC["cases"] if row["name"] == SPEC["printed"]["case"])
    report = report_of(printed["passes"], printed["fails"], printed["items"])
    path.write_text(json.dumps(report), encoding="utf-8")
    run = subprocess.run(
        [sys.executable, str(SCRIPT), str(path)], capture_output=True, text=True, check=False
    )
    assert run.returncode == 0, run.stderr
    assert run.stdout == "\n".join(SPEC["printed"]["lines"]) + "\n"
    assert [entry.name for entry in tmp_path.iterdir()] == ["development.json"]
    holdout = {**report_of([[0.9]], [[0.1]]), "split": "holdout"}
    path.write_text(json.dumps(holdout), encoding="utf-8")
    refused = subprocess.run(
        [sys.executable, str(SCRIPT), str(path)], capture_output=True, text=True, check=False
    )
    assert refused.returncode != 0
    assert "never on holdout" in refused.stderr
