"""The calibration status of an LLM grader in the red-team catalog (`spec/redteam/catalog.json`).

The public calibration page gives one status per tested metric. An unlisted grader is uncalibrated.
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


def status_of(metric: str) -> str:
    """The status of a metric in the public table, or uncalibrated if absent."""
    for line in SUMMARY.splitlines():
        if line.startswith(f"| `{metric}`"):
            return line.split("|")[4].strip()
    return "uncalibrated"


@pytest.mark.parametrize("name", LLM)
def test_the_status_of_an_llm_grader_matches_the_public_page(
    name: str,
) -> None:
    assert GRADERS[name]["calibration"] == status_of(metric_of(name))
