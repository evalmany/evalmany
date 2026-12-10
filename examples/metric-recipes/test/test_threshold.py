from __future__ import annotations

import asyncio
import copy
import inspect
import json
import re
import subprocess
import sys
from collections.abc import Coroutine
from pathlib import Path
from typing import Any, cast

import pytest
from support import read_spec
from threshold import GRID, pick_threshold, threshold_lines

import trialkit.judge.metrics as metrics
from trialkit.core import DecisionReply, EvalCase, ScoreValue, from_decision_function
from trialkit.core.testing import trial_context
from trialkit.judge import metric_judge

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


def row_of(cell: Any, index: int) -> dict[str, Any]:
    """The row that the decision judge records for a question."""
    name = f"q{index + 1}"
    if isinstance(cell, (int, float)):
        return {
            "name": name,
            "kind": "yesNo",
            "weight": 1,
            "value": cell,
            "applicable": True,
            "probabilities": {"yes": cell, "no": 1 - cell},
        }
    return {
        "name": name,
        "kind": "choice",
        "weight": 1,
        "applicable": cell["value"] is not None,
        "probabilities": {},
        **cell,
    }


def decision_report_of(
    rows: list[tuple[bool, list[dict[str, Any]]]], recipe: str
) -> dict[str, Any]:
    return {
        "split": "development",
        "complete": True,
        "decisions": "fake:decisions",
        "reports": [
            {
                "id": recipe,
                "results": [
                    {"caseId": f"case-{i}", "human": human} for i, (human, _) in enumerate(rows)
                ],
                "decisionResults": [
                    {"caseId": f"case-{i}", "questions": questions}
                    for i, (_, questions) in enumerate(rows)
                ],
            }
        ],
    }


def decision_report(passes: list[Any], fails: list[Any]) -> dict[str, Any]:
    rows = [(True, cells) for cells in passes] + [(False, cells) for cells in fails]
    return decision_report_of(
        [(human, [row_of(cell, i) for i, cell in enumerate(cells)]) for human, cells in rows],
        "faithfulness",
    )


def sweep_of(result: dict[str, Any]) -> list[list[Any]]:
    return [[step["threshold"], step["truePasses"], step["trueFails"]] for step in result["sweep"]]


@pytest.mark.parametrize("row", SPEC["decision"]["cases"], ids=lambda row: row["name"])
def test_decision_report_sweeps_the_value_of_the_decision_judge(row: dict[str, Any]) -> None:
    result = pick_threshold(decision_report(row["passes"], row["fails"]))
    expected = row["expected"]
    for key in ("cases", "passes", "fails", "picked", "balanced"):
        assert result[key] == expected[key]
    assert sweep_of(result) == expected["sweep"]


def test_a_hybrid_report_with_an_extractor_still_uses_the_smallest_yes_probability() -> None:
    row = SPEC["decision"]["cases"][0]
    hybrid = {**decision_report(row["passes"], row["fails"]), "extractor": "fake:extractor"}
    assert pick_threshold(hybrid) == pick_threshold(report_of(row["passes"], row["fails"]))
    assert sweep_of(pick_threshold(hybrid)) != row["expected"]["sweep"]


def test_a_decision_report_may_name_any_verdict_recipe() -> None:
    row = SPEC["decision"]["cases"][0]
    report = decision_report(row["passes"], row["fails"])
    report["reports"][0]["id"] = "citation-grounding"
    assert pick_threshold(report)["id"] == "citation-grounding"


def test_refuses_a_question_row_without_a_value_or_a_weight() -> None:
    report = decision_report([[0.9]], [[0.1]])
    del report["reports"][0]["decisionResults"][0]["questions"][0]["weight"]
    message = "faithfulness: case case-0 question q1 has no value from 0 to 1 and a positive weight"
    with pytest.raises(ValueError, match=f"^{re.escape(message)}$"):
        pick_threshold(report)


@pytest.mark.parametrize(
    "recipe", SPEC["decision"]["reproduction"]["recipes"], ids=lambda recipe: recipe["id"]
)
def test_the_sweep_gives_the_verdicts_of_the_decision_judge_at_every_threshold(
    recipe: dict[str, Any],
) -> None:
    metric = getattr(metrics, f"{recipe['metric'].split('@')[0].replace('-', '_')}_v1")
    evidence = {"request": "Which plan?", "sources": ["Pro includes support."], "answer": "Pro."}

    def decide(answers: Any) -> Any:
        return from_decision_function(
            "fake:decisions", lambda _request: DecisionReply("snapshot", answers)
        )

    def run(threshold: float) -> list[tuple[bool, ScoreValue]]:
        results = []
        for case in recipe["cases"]:
            judge = metric_judge(metric, decisions=decide(case["answers"]), threshold=threshold)
            score = judge.score(EvalCase("c", "input"), evidence, trial_context())
            if inspect.isawaitable(score):
                score = asyncio.run(cast(Coroutine[Any, Any, ScoreValue], score))
            results.append((case["human"], score))
        return results

    # The rows that the judge records feed the sweep.
    recorded = run(0.5)
    report = decision_report_of(
        [(human, score.data["questions"]) for human, score in recorded], recipe["id"]
    )
    sweep = pick_threshold(report)["sweep"]
    for step in sweep:
        verdicts = run(step["threshold"])
        assert step == {
            "threshold": step["threshold"],
            "truePasses": sum(human and score.passed for human, score in verdicts),
            "trueFails": sum(not human and not score.passed for human, score in verdicts),
        }
    assert any(step["threshold"] == SPEC["decision"]["reproduction"]["threshold"] for step in sweep)
