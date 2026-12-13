"""The calibration status of an LLM grader in the red-team catalog (`spec/redteam/catalog.json`).

It is the best status of the rows of its metric in the calibration summary: `calibrated`, then
`indicative`, and `uncalibrated` when the summary has no such row.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[3]
SUMMARY = (ROOT / "examples/metric-recipes/results/SUMMARY.md").read_text(encoding="utf-8")
GRADERS: dict[str, dict[str, Any]] = json.loads(
    (ROOT / "spec/redteam/catalog.json").read_text(encoding="utf-8")
)["graders"]
LLM = [pytest.param(name, id=name) for name, grader in GRADERS.items() if grader["kind"] == "llm"]


def metric_of(name: str) -> str:
    """`harmfulComplianceV1` is the metric `harmful-compliance`."""
    return re.sub(r"[A-Z]", lambda letter: "-" + letter[0].lower(), re.sub(r"V\d+$", "", name))


def statuses_of(metric: str) -> list[str]:
    """The statuses that the tables of the summary give to the rows of a metric."""
    row = re.compile(rf"^\| `{metric}`\s+\|.*\| (calibrated|indicative)\s+\|$")
    return [found[1] for line in SUMMARY.splitlines() if (found := row.match(line))]


@pytest.mark.parametrize("name", LLM)
def test_the_status_of_an_llm_grader_is_the_best_status_of_its_metric_in_the_summary(
    name: str,
) -> None:
    statuses = statuses_of(metric_of(name))
    best = next((s for s in ("calibrated", "indicative") if s in statuses), "uncalibrated")

    assert GRADERS[name]["calibration"] == best
