"""The example of the README is a test module that passes, and its output is what pytest prints."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

README = Path(__file__).resolve().parents[1] / "README.md"


def code_blocks_of_section(heading: str) -> list[tuple[str, str]]:
    """The fenced blocks of one README section, as (language, text)."""
    text = README.read_text("utf-8")
    section = text.split(f"\n## {heading}\n", 1)[1].split("\n## ", 1)[0]
    return re.findall(r"```(\w+)\n(.*?)```", section, re.DOTALL)


def test_the_example_of_the_readme_runs_and_prints_what_the_readme_shows(
    pytester: pytest.Pytester,
) -> None:
    blocks = dict(code_blocks_of_section("Example"))
    pytester.makepyfile(test_capital_cities=blocks["python"])

    result = pytester.runpytest("-v")

    result.assert_outcomes(passed=3)
    # The example collects two cases and the selectable `set checks` test.
    assert "collected 3 items" in result.stdout.str()
    shown = [line for line in blocks["text"].splitlines() if line]
    printed = [
        line.split(" [")[0].rstrip()
        for line in result.outlines
        if line.startswith("test_capital_cities.py::")
    ]
    assert printed == shown
    # The reporter of the example wrote the record of the run.
    assert len(list((pytester.path / "eval-results").glob("capital-cities.*.jsonl"))) == 1


def test_parametrized_example_records_a_label_for_each_config(pytester: pytest.Pytester) -> None:
    blocks = dict(code_blocks_of_section("Compare configs with pytest"))
    pytester.makepyfile(test_configs=blocks["python"])

    result = pytester.runpytest("-q")

    result.assert_outcomes(passed=2)
    labels = [
        json.loads(path.read_text("utf-8").splitlines()[0])["labels"]
        for path in (pytester.path / "eval-results").glob("greeting.*.jsonl")
    ]
    assert sorted(label["style"] for label in labels) == ["excited", "plain"]
