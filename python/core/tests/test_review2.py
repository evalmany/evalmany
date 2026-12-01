"""Regressions for reviewed core boundaries."""

from __future__ import annotations

import json
from typing import Any

import pytest

from python.core.tests.support import SPEC, asynctest
from trialkit.core import Dataset, EvalCase, EvalDefinition, ScoreValue, scorer
from trialkit.core.adapter import start_run

IDENTITY = json.loads((SPEC / "fixtures/registered-case.json").read_text("utf-8"))


@pytest.mark.parametrize("replacement", IDENTITY["replacements"])
@asynctest
async def test_registered_case(replacement: dict[str, Any]) -> None:
    inputs: list[str] = []

    def task(value: str) -> str:
        inputs.append(value)
        return "right"

    @scorer(name="equals", version="1")
    def equals(case: EvalCase[str, str], output: str, *_: Any) -> ScoreValue:
        return ScoreValue(int(output == case.expected), passed=output == case.expected)

    run = await start_run(
        EvalDefinition(
            "registered case", Dataset(cases=[EvalCase(**IDENTITY["original"])]), task, [equals]
        )
    )
    result = await run.run_case(EvalCase(**replacement))
    finished = await run.finish()
    assert result.outcome == "fail"
    assert inputs == ["input"]
    assert not finished.summary.ok
