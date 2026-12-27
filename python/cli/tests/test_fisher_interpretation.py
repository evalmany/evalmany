"""Fisher is a descriptive conditional test, not a repeated-outcome noise claim."""

import json
from pathlib import Path

import pytest

from evalmany.cli._history.read import read_history
from evalmany.cli._history.types import HistoryRun
from evalmany.cli._model.compare import compare_runs
from evalmany.cli._render.comparison import render_comparison

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
EXPECTED = json.loads((ROOT / "fisher-interpretation.json").read_text(encoding="utf-8"))


def _runs(side: str) -> list[HistoryRun]:
    name = f"fisher-repeat-{side}.jsonl"
    return [{**run, "file": name} for run in read_history([str(ROOT / name)])["runs"]]


@pytest.mark.parametrize("format", ["text", "markdown"])
def test_conditional_fisher_interpretation(format: str) -> None:
    model = compare_runs(_runs("base"), _runs("head"))
    assert model["failed"] is False
    text = render_comparison(model, format)
    assert EXPECTED["note"] in text
    assert EXPECTED["kind"] in text
    assert text == (ROOT / f"expected/fisher-dependent-{format}.txt").read_text(encoding="utf-8")
