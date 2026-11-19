"""The example of the README is a test module that passes, and its output is what pytest prints."""

from __future__ import annotations

import re
from pathlib import Path

import pytest

README = Path(__file__).resolve().parents[1] / "README.md"


def code_blocks_of_example_section() -> list[tuple[str, str]]:
    """The fenced blocks of the section `Example` of the README, as (language, text)."""
    text = README.read_text("utf-8")
    section = text.split("\n## Example\n", 1)[1].split("\n## ", 1)[0]
    return re.findall(r"```(\w+)\n(.*?)```", section, re.DOTALL)


def test_the_example_of_the_readme_runs_and_prints_what_the_readme_shows(
    pytester: pytest.Pytester,
) -> None:
    blocks = dict(code_blocks_of_example_section())
    pytester.makepyfile(test_capital_cities=blocks["python"])

    result = pytester.runpytest("-v")

    result.assert_outcomes(passed=3)
    # The README says that the header counts the cases, not `set checks`, while three tests pass.
    assert "collected 2 items" in result.stdout.str()
    shown = [line for line in blocks["text"].splitlines() if line]
    printed = [
        line.split(" [")[0].rstrip()
        for line in result.outlines
        if line.startswith("test_capital_cities.py::")
    ]
    assert printed == shown
    # The reporter of the example wrote the record of the run.
    assert len(list((pytester.path / "eval-results").glob("capital-cities.*.jsonl"))) == 1
