"""Picks the threshold of a hybrid judge from a development report (spec/calibration.md).

Run: python examples/metric-recipes/threshold.py DEVELOPMENT_REPORT_JSON [--recipe ID]

It prints the sweep and the pick and writes nothing. Never run it on a holdout report.
"""

from __future__ import annotations

import json
import sys
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from calibrate import fixed

from trialkit.core.util import describe_value

GRID = (
    0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5,
    0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95, 1,
)  # fmt: skip
"""The thresholds that the sweep tries: 0.05 to 1.00 in steps of 0.05."""
DEFAULT_STEP = GRID.index(0.5)
"""The index of the default threshold of the judge, 0.5."""


USAGE = "Usage: python examples/metric-recipes/threshold.py DEVELOPMENT_REPORT_JSON [--recipe ID]"


def _recipe_of(report: Mapping[str, Any], recipe: str | None) -> Mapping[str, Any]:
    """The recipe report to sweep, after the checks of the whole report."""
    if report.get("split") != "development":
        raise ValueError(
            "The report is not a development report; pick the threshold on development data, "
            "never on holdout"
        )
    if report.get("complete") is not True:
        raise ValueError(
            "The report is not complete; pick the threshold on the report of a complete "
            "development run"
        )
    named: list[Mapping[str, Any]] = [
        row for row in report.get("reports", []) if "decisionResults" in row
    ]
    ids = [str(row["id"]) for row in named]
    if recipe is None:
        if len(named) != 1:
            raise ValueError(
                f"Name the recipe with --recipe; the report has {len(named)} with decision "
                f"results: {', '.join(ids) or 'none'}"
            )
        return named[0]
    if recipe not in ids:
        raise ValueError(f"{recipe}: the report has no such recipe with decision results")
    return named[ids.index(recipe)]


def _yes_of(name: str, case_id: str, questions: Sequence[Mapping[str, Any]]) -> list[float]:
    """The yes probability of each check of a case."""
    result: list[float] = []
    for question in questions:
        probabilities = question.get("probabilities")
        yes = probabilities.get("yes") if isinstance(probabilities, Mapping) else None
        if isinstance(yes, bool) or not isinstance(yes, (int, float)) or not 0 <= yes <= 1:
            raise ValueError(
                f"{name}: case {case_id} question {question.get('name')} "
                "has no finite yes probability from 0 to 1"
            )
        result.append(float(yes))
    return result


def _judge_value(name: str, case_id: str, questions: Sequence[Mapping[str, Any]]) -> float:
    """The value that the decision judge gives a case, from the question rows that it recorded.

    The weight-normalized mean of the values of the applicable rows, 1 when none applies. It
    repeats `grade_decision_rows` of `trialkit.judge`, in the same order of operations. The test of
    this file runs the real judge against it.
    """
    for question in questions:
        value, weight = question.get("value"), question.get("weight")
        if value is not None and (
            isinstance(value, bool)
            or not isinstance(value, (int, float))
            or not 0 <= value <= 1
            or isinstance(weight, bool)
            or not isinstance(weight, (int, float))
            or not 0 < weight < float("inf")
        ):
            raise ValueError(
                f"{name}: case {case_id} question {question.get('name')} "
                "has no value from 0 to 1 and a positive weight"
            )
    scale = max((q["weight"] for q in questions if q.get("value") is not None), default=1.0)
    total = weights = 0.0
    for question in questions:
        if question.get("value") is None:
            continue
        weight = question["weight"] / scale
        total += question["value"] * weight
        weights += weight
    return min(1.0, total / weights) if weights else 1.0


def _statistic(
    name: str, case_id: str, questions: Sequence[Mapping[str, Any]], *, decision: bool
) -> float:
    """What a case is swept by: the judge value of a decision report, else its smallest yes."""
    return (
        _judge_value(name, case_id, questions)
        if decision
        else min(_yes_of(name, case_id, questions))
    )


def pick_threshold(report: Mapping[str, Any], recipe: str | None = None) -> dict[str, Any]:
    """The sweep of the grid over a development report, and the threshold that it picks.

    A case passes at a threshold `t` when its statistic reaches `t`, which is what the judge does
    with that threshold. A decision report (`decisions`, no `extractor`) uses the value of the
    decision judge and accepts any verdict recipe. A hybrid report uses its smallest yes
    probability, and is for faithfulness with `sentences` only: claims decide by a fixed band. The
    pick maximizes balanced accuracy. Among ties it takes the threshold nearest to 0.5 in grid
    steps, the higher on a tie.
    """
    chosen = _recipe_of(report, recipe)
    name = chosen["id"]
    if "trials" in chosen:
        raise ValueError(f"{name}: the report has trials; pick the threshold on a single-trial run")
    decision = "decisions" in report and "extractor" not in report
    if not decision:
        if name != "faithfulness":
            raise ValueError(f"{name}: the threshold pick is for faithfulness only")
        items = report.get("settings", {}).get("items")
        if items is not None and items != "sentences":
            raise ValueError(
                f'{name}: the threshold pick is for runs with settings.items "sentences" '
                "(the default); claims decide by a fixed band"
            )
    decided = {row["caseId"]: row["questions"] for row in chosen["decisionResults"]}
    passes: list[float] = []
    fails: list[float] = []
    for result in chosen["results"]:
        human = result["human"]
        if not isinstance(human, bool):
            raise TypeError(
                f"{name}: a verdict recipe has boolean human labels, got {describe_value(human)}"
            )
        if result["caseId"] not in decided:
            raise ValueError(f"{name}: case {result['caseId']} has no decision result")
        questions = decided[result["caseId"]]
        if not questions:
            raise ValueError(f"{name}: case {result['caseId']} has no decision questions")
        (passes if human else fails).append(
            _statistic(name, result["caseId"], questions, decision=decision)
        )
    if not passes or not fails:
        raise ValueError(
            f"{name}: the threshold needs at least one human pass and one human fail, "
            f"got {len(passes)} and {len(fails)}"
        )

    sweep: list[dict[str, Any]] = [
        {
            "threshold": threshold,
            "truePasses": sum(statistic >= threshold for statistic in passes),
            "trueFails": sum(statistic < threshold for statistic in fails),
        }
        for threshold in GRID
    ]

    # Balanced accuracy is (truePasses / passes + trueFails / fails) / 2. Compare it as the whole
    # number truePasses * fails + trueFails * passes, so that ties are exact.
    def rank(index: int) -> tuple[int, int, int]:
        row = sweep[index]
        score = row["truePasses"] * len(fails) + row["trueFails"] * len(passes)
        return score, -abs(index - DEFAULT_STEP), index

    best = max(range(len(sweep)), key=rank)
    row = sweep[best]
    balanced = (row["truePasses"] / len(passes) + row["trueFails"] / len(fails)) / 2
    return {
        "id": name,
        "cases": len(passes) + len(fails),
        "passes": len(passes),
        "fails": len(fails),
        "sweep": sweep,
        "picked": row["threshold"],
        "balanced": balanced,
    }


def threshold_lines(result: Mapping[str, Any]) -> list[str]:
    """What the command prints: the counts, one line for each threshold, and the pick."""
    name, passes, fails = result["id"], result["passes"], result["fails"]
    lines = [
        f"{name}: {result['cases']} development cases, {passes} human passes, {fails} human fails"
    ]
    for row in result["sweep"]:
        balanced = (row["truePasses"] / passes + row["trueFails"] / fails) / 2
        lines.append(
            f"{name}: threshold {row['threshold']:.2f}: TPR {row['truePasses']}/{passes}, "
            f"TNR {row['trueFails']}/{fails}, balanced accuracy {fixed(balanced)}"
        )
    lines.append(
        f"{name}: picked threshold {result['picked']:.2f} "
        f"(balanced accuracy {fixed(result['balanced'])})"
    )
    lines.append(
        f"Set settings.threshold to {result['picked']:.2f} in the model module and run "
        "development again. Never pick a threshold from holdout data."
    )
    return lines


def main(argv: Sequence[str]) -> None:
    arguments = list(argv)
    recipe = None
    if "--recipe" in arguments:
        index = arguments.index("--recipe")
        if index + 1 >= len(arguments):
            raise TypeError("--recipe needs a value")
        recipe = arguments[index + 1]
        del arguments[index : index + 2]
    if len(arguments) != 1:
        raise TypeError(USAGE)
    report = json.loads(Path(arguments[0]).read_text(encoding="utf-8"))
    sys.stdout.write("\n".join(threshold_lines(pick_threshold(report, recipe))) + "\n")


if __name__ == "__main__":
    main(sys.argv[1:])
