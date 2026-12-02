"""Regressions for reviewed core boundaries."""

from __future__ import annotations

import json
from collections.abc import Iterator, Sequence
from typing import Any

import pytest

from python.core.tests.support import SPEC, MemoryReporter, asynctest
from trialkit.core import (
    CaseResult,
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    _run,
    dataset_hash,
    rate,
    run_eval,
    scorer,
)
from trialkit.core._validate import CheckedDefinition, RunOptions
from trialkit.core.adapter import create_suite, start_run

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


@pytest.mark.parametrize("edited_list", IDENTITY["execution"]["lists"])
@pytest.mark.parametrize("in_suite", [False, True])
@asynctest
async def test_captures_checked_execution_plan(edited_list: str, *, in_suite: bool) -> None:
    fixture = IDENTITY["execution"]
    row = EvalCase[str, str](**fixture["case"])

    @scorer(name="equals", version="1")
    def equals(case: EvalCase[str, str], output: str, *_: Any) -> ScoreValue:
        return ScoreValue(0, passed=output == case.expected)

    class Floor:
        name = "floor"

        def evaluate(self, _: Sequence[CaseResult], /) -> ScoreValue:
            return ScoreValue(0, passed=False)

    scorers = [equals]
    checks = [Floor()]

    def task(value: str) -> str:
        return value

    definition = EvalDefinition(
        "execution plan", Dataset(cases=[row]), task, scorers, checks=checks
    )
    reporter = MemoryReporter()
    if in_suite:
        suite = create_suite(definition, reporters=[reporter])
        try:
            (scorers if edited_list == "scorers" else checks).clear()
            case_test, check_test = suite.tests
            with pytest.raises(AssertionError, match="equals"):
                await case_test.run()
            with pytest.raises(AssertionError, match="floor"):
                await check_test.run()
        finally:
            assert await suite.close() == []
    else:
        run = await start_run(definition, reporters=[reporter])
        (scorers if edited_list == "scorers" else checks).clear()
        await run.run_case(row)
        await run.finish()

    case = next(event for event in reporter.events if event["type"] == "CaseCompleted")
    trial = next(event for event in reporter.events if event["type"] == "TrialCompleted")
    check = next(event for event in reporter.events if event["type"] == "CheckCompleted")
    completed = next(event for event in reporter.events if event["type"] == "RunCompleted")
    assert case["outcome"] == check["outcome"] == fixture["outcome"]
    assert trial["scores"][0]["name"] == "equals"
    assert trial["scores"][0]["pass"] is False
    assert completed["summary"]["ok"] is False


@asynctest
async def test_run_eval_uses_registered_membership(monkeypatch: pytest.MonkeyPatch) -> None:
    fixture = IDENTITY["membership"]
    cases = [EvalCase(**row, tags=["original"]) for row in fixture["cases"]]
    original_id = cases[0].id
    tags = cases[0].tags
    assert isinstance(tags, list)
    digest = dataset_hash(Dataset(cases=cases))
    reporter = MemoryReporter()
    start = _run.begin_run

    async def mutate(checked: CheckedDefinition, options: RunOptions) -> _run.Run[Any, Any]:
        tags.append("late")
        object.__setattr__(cases[0], "id", "renamed")
        cases[:] = [EvalCase(**fixture["appended"])]
        return await start(checked, options)

    @scorer(name="equals", version="1")
    def equals(case: EvalCase[str, str], output: str, *_: Any) -> ScoreValue:
        return ScoreValue(int(output == case.expected), passed=output == case.expected)

    monkeypatch.setattr(_run, "begin_run", mutate)
    result = await run_eval(
        EvalDefinition("run membership", Dataset(cases=cases), lambda value: value, [equals]),
        reporters=[reporter],
    )
    assert [row.outcome for row in result.cases] == fixture["outcomes"]
    assert [(row.case_id, row.tags) for row in result.cases] == [
        (original_id, ("original",)),
        ("good", ("original",)),
    ]
    assert result.summary.cases == fixture["counts"]
    assert reporter.events[0]["dataset"]["hash"] == digest


@asynctest
async def test_registers_accepted_sequence_without_rerunning_user_constructors() -> None:
    constructed: list[str] = []
    original = EvalCase(id="original", input="right")
    iterations = 0

    class ChangingRows(list[EvalCase[str, str]]):
        def __iter__(self) -> Iterator[EvalCase[str, str]]:
            nonlocal iterations
            iterations += 1
            if iterations == 1:
                return super().__iter__()
            return iter([EvalCase(id="unexpected", input="wrong")])

    class CustomDataset(Dataset[str, str]):
        def __init__(self, rows: ChangingRows) -> None:
            super().__init__(cases=rows)
            constructed.append("dataset")

    class CustomDefinition(EvalDefinition[str, str, str]):
        def __post_init__(self) -> None:
            super().__post_init__()
            constructed.append("definition")

    @scorer(name="right", version="1")
    def passing(_case: EvalCase[str, str], value: str, *_: Any) -> ScoreValue:
        return ScoreValue(float(value == "right"), passed=value == "right")

    rows = ChangingRows([original])
    reporter = MemoryReporter()
    state = {"where_ready": False, "filter_ready": False}
    seen: list[tuple[str, str, bool]] = []

    def filter_case(row: EvalCase[Any, Any]) -> bool:
        seen.append((row.id, row.input, state["filter_ready"]))
        return state["filter_ready"]

    suite = create_suite(
        CustomDefinition(
            "constructors",
            CustomDataset(rows),
            lambda value: value,
            [passing],
            checks=[rate("on dispatch", where=lambda row: state["where_ready"]).at_least(1)],
        ),
        reporters=[reporter],
        filter=filter_case,
        concurrency=2,
    )
    try:
        assert constructed == ["dataset", "definition"]
        assert iterations == 1
        assert seen == []
        state["where_ready"] = state["filter_ready"] = True
        suite.select(["original", "set checks"])
        assert [test.name for test in suite.tests] == ["original", "set checks"]
        assert [(await test.run()).status for test in suite.tests] == ["pass", "pass"]
        assert seen == [("original", "right", True)]
        assert reporter.events[0]["dataset"]["hash"] == dataset_hash(Dataset(cases=[original]))
    finally:
        assert await suite.close() == []
