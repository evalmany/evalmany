"""Regressions for reviewed core boundaries."""

from __future__ import annotations

import json
from typing import Any

import pytest

from python.core.tests.support import SPEC, MemoryReporter, asynctest
from trialkit.core import Dataset, EvalCase, EvalDefinition, ScoreValue, rate, run_eval, scorer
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


@pytest.mark.parametrize("mutation", IDENTITY["membership"]["mutations"])
@pytest.mark.parametrize("after_execution", [False, True])
@asynctest
async def test_registered_membership(mutation: str, *, after_execution: bool) -> None:
    fixture = IDENTITY["membership"]
    cases = [EvalCase(**row) for row in fixture["cases"]]
    registered = tuple(cases)
    reporter = MemoryReporter()

    @scorer(name="equals", version="1")
    def equals(case: EvalCase[str, str], output: str, *_: Any) -> ScoreValue:
        return ScoreValue(int(output == case.expected), passed=output == case.expected)

    run = await start_run(
        EvalDefinition(
            "registered membership",
            Dataset(cases=cases),
            lambda value: value,
            [equals],
            checks=[rate("all pass").at_least(1)],
        ),
        reporters=[reporter],
    )
    if after_execution:
        for row in registered:
            await run.run_case(row)
    appended = EvalCase(**fixture["appended"])
    if mutation == "remove":
        cases.pop(0)
    elif mutation == "append":
        cases.append(appended)
    else:
        cases.reverse()
    if not after_execution:
        for row in registered:
            await run.run_case(row)
    with pytest.raises(RuntimeError, match="not in the dataset"):
        await run.run_case(appended)
    result = await run.finish()
    events = [event for event in reporter.events if event["type"] == "CaseCompleted"]
    assert [row.case_id for row in result.cases] == [row.id for row in registered]
    assert [row.outcome for row in result.cases] == fixture["outcomes"]
    assert [event["outcome"] for event in events] == fixture["outcomes"]
    assert result.summary.cases == fixture["counts"]
    assert result.checks[0].outcome == "fail"
    assert not result.summary.ok


@asynctest
async def test_run_eval_uses_registered_membership() -> None:
    fixture = IDENTITY["membership"]
    cases = [EvalCase(**row) for row in fixture["cases"]]

    def task(value: str) -> str:
        if value == "wrong":
            cases.pop(0)
        return value

    @scorer(name="equals", version="1")
    def equals(case: EvalCase[str, str], output: str, *_: Any) -> ScoreValue:
        return ScoreValue(int(output == case.expected), passed=output == case.expected)

    result = await run_eval(EvalDefinition("run membership", Dataset(cases=cases), task, [equals]))
    assert [row.outcome for row in result.cases] == fixture["outcomes"]
    assert result.summary.cases == fixture["counts"]
