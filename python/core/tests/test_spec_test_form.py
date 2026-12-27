"""Runs the shared fixtures of the test form, which the TypeScript tests run as well.

`input-hash.json`, `trial-counts.json`, `run-attachment.json`, `trial-outcomes.json` and the
`testForm` block of `dataset-hash.json`. `spec/test-form.md` describes the formats. The body of
a test is a script of steps in the fixture, so that both languages run the same bodies.
"""

from __future__ import annotations

import asyncio
import copy
import functools
from collections.abc import Callable, Coroutine
from typing import Any

import pytest

from evalmany.core import (
    AtLeast,
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    Score,
    ScoreValue,
    TrialContext,
    dataset_hash,
    run_eval,
    scorer,
)
from evalmany.core._definitions import InputlessDataset
from evalmany.core._errors import SkipSignal, is_misuse
from evalmany.core._hashing import hashed_cases, input_hash
from evalmany.core.adapter import (
    CaseMarks,
    EvalSettings,
    EvalTestContext,
    create_eval_suite,
    eval_settings,
    trial_counts,
)
from evalmany.core.util import canonical_json
from python.core.tests.support import MemoryReporter, asynctest, read_spec, revive, single_case_eval

INPUT_HASH = read_spec("fixtures/input-hash.json")
TRIAL_COUNTS = read_spec("fixtures/trial-counts.json")
RUN_ATTACHMENT = read_spec("fixtures/run-attachment.json")
TRIAL_OUTCOMES = read_spec("fixtures/trial-outcomes.json")
DATASET_HASH = read_spec("fixtures/dataset-hash.json")


class ScriptedError(Exception):
    """What a step that throws raises, and what a task that throws raises: it names the error."""


class UnreadableOutput(dict[str, Any]):
    """An output whose members raise an error of the user when core reads them."""

    def __getitem__(self, key: str) -> Any:
        raise RuntimeError("unreadable output")


@scorer(name="ok", version="1")
def ok(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
    return ScoreValue(1.0, passed=True)


def task_of_the_fixtures(value: Any, ctx: TrialContext) -> Any:
    """The task of the fixtures: it returns its input, or throws what the input says.

    `throw` is an error that says nothing about infrastructure, so the trial fails. `infrastructure`
    is an `InfrastructureError`, so the trial ends in `error`. `corrupt` makes its input a cycle,
    and `unreadable` returns an output that raises when core reads it.
    """
    if isinstance(value, dict) and value.get("corrupt") is True:
        value["self"] = value
    if isinstance(value, dict) and value.get("unreadable") is True:
        return UnreadableOutput(ok=True)
    if isinstance(value, dict) and "throw" in value:
        raise ScriptedError(value["throw"])
    if isinstance(value, dict) and "infrastructure" in value:
        raise InfrastructureError(value["infrastructure"])
    if isinstance(value, dict) and "assertion" in value:
        raise AssertionError(value["assertion"])
    return value


def settings_of(policy: dict[str, Any] | None = None, **fields: Any) -> EvalSettings:
    spec = policy or {}
    verdict = spec.get("verdict", "all")
    return eval_settings(
        "fixture",
        task=task_of_the_fixtures,
        trials=spec.get("trials", 1),
        verdict=AtLeast(verdict["atLeast"]) if isinstance(verdict, dict) else verdict,
        early_stop=spec.get("earlyStop", True),
        error_retries=spec.get("errorRetries", 0),
        **fields,
    )


# --- input-hash.json ---------------------------------------------------------------------------


def test_the_input_hash_fixture_has_rows() -> None:
    assert len(INPUT_HASH["cases"]) >= 10


@pytest.mark.parametrize("row", INPUT_HASH["cases"], ids=lambda row: row["why"])
def test_input_hash_is_the_hash_of_the_canonical_json_of_the_input(row: dict[str, Any]) -> None:
    value = revive(row["input"])

    assert canonical_json(value) == row["canonical"]
    assert input_hash(value) == row["inputHash"]


@pytest.mark.parametrize("row", INPUT_HASH["cases"], ids=lambda row: row["why"])
@asynctest
async def test_a_case_of_the_definition_form_records_the_hash_of_its_input(
    row: dict[str, Any],
) -> None:
    reporter = MemoryReporter()
    definition = single_case_eval(
        lambda _, ctx: "right",
        dataset=Dataset(cases=[EvalCase(id="c", input=revive(row["input"]))]),
    )

    result = await run_eval(definition, reporters=[reporter])

    (completed,) = [e for e in reporter.events if e["type"] == "CaseCompleted"]
    assert completed["inputHash"] == row["inputHash"]
    assert result.cases[0].input_hash == row["inputHash"]


@pytest.mark.parametrize("row", INPUT_HASH["cases"], ids=lambda row: row["why"])
@asynctest
async def test_a_case_of_the_test_form_records_the_hash_of_its_first_run_input(
    row: dict[str, Any],
) -> None:
    reporter = MemoryReporter()
    suite = create_eval_suite(settings_of(reporters=[reporter]), [("c", CaseMarks())])

    async def body(test: EvalTestContext) -> None:
        await test.run(revive(row["input"]))

    await suite.cases[0].run(body)
    await suite.close()

    (completed,) = [e for e in reporter.events if e["type"] == "CaseCompleted"]
    assert completed["inputHash"] == row["inputHash"]


# --- trial-counts.json -------------------------------------------------------------------------


def test_the_trial_counts_fixture_has_rows() -> None:
    assert len(TRIAL_COUNTS["cases"]) >= 6


@pytest.mark.parametrize("row", TRIAL_COUNTS["cases"], ids=lambda row: row["text"])
def test_trial_counts_give_the_text_of_the_fixture(row: dict[str, Any]) -> None:
    assert (
        trial_counts(row["passes"], row["failures"], row["errors"], row.get("needs")) == row["text"]
    )


# --- dataset-hash.json, the test form ----------------------------------------------------------


def test_the_dataset_of_the_test_form_has_the_ids_and_the_marks_of_its_cases_and_no_input() -> None:
    block = DATASET_HASH["testForm"]
    cases = [
        EvalCase(
            id=case["id"],
            input=None,
            tags=tuple(case.get("tags", ())),
            metadata=case.get("metadata", {}),
            skip=case.get("skip"),
            xfail=case.get("xfail"),
        )
        for case in block["dataset"]["cases"]
    ]
    dataset = InputlessDataset(cases=cases)

    assert canonical_json(hashed_cases(dataset)) == block["canonical"]
    assert dataset_hash(dataset) == block["hash"]
    # The same cases with an input of `None` have another hash: the input is part of the other one.
    assert dataset_hash(Dataset(cases=cases)) != block["hash"]


@asynctest
async def test_the_run_of_the_test_form_records_the_hash_of_the_dataset_of_the_fixture() -> None:
    block = DATASET_HASH["testForm"]
    reporter = MemoryReporter()
    cases = [
        (
            case["id"],
            CaseMarks(
                tags=tuple(case.get("tags", ())),
                metadata=case.get("metadata", {}),
                skip=case.get("skip"),
                xfail=case.get("xfail"),
            ),
        )
        for case in block["dataset"]["cases"]
    ]

    suite = create_eval_suite(settings_of(reporters=[reporter]), cases)

    async def body(test: EvalTestContext) -> None:
        await test.run("x")

    await suite.cases[0].run(body)
    await suite.close()
    started = reporter.events[0]
    assert started["dataset"]["hash"] == block["hash"]
    assert started["dataset"]["size"] == len(cases)
    assert started["dataset"]["id"] == "fixture"


# --- run-attachment.json -----------------------------------------------------------------------


def test_the_run_attachment_fixture_has_rows() -> None:
    assert len(RUN_ATTACHMENT["cases"]) >= 8


def run_attachments(trials: Any) -> list[Any]:
    return [
        attachment.value
        for trial in trials
        for attachment in trial.attachments
        if attachment.name == "run"
    ]


def run_attachment_task(row: dict[str, Any]) -> Any:
    """The task of a row: it can change its input, then it raises or returns."""

    def task(value: Any, ctx: TrialContext) -> Any:
        if row.get("corrupts"):
            value["self"] = value
        if row.get("throws"):
            raise ScriptedError("the task threw")
        if row.get("infrastructure"):
            raise InfrastructureError("the task threw")
        return revive(row["output"])

    return task


def trial_outcomes(events: list[dict[str, Any]]) -> list[str]:
    return [event["outcome"] for event in events if event["type"] == "TrialCompleted"]


def raised_by(row: dict[str, Any]) -> type[BaseException] | None:
    """What the test of a row raises in the test form: the task threw, and the case ended."""
    if row.get("throws"):
        # An error that says nothing about infrastructure fails the case.
        return AssertionError
    if row.get("infrastructure"):
        return InfrastructureError
    return None


@pytest.mark.parametrize("row", RUN_ATTACHMENT["cases"], ids=lambda row: row["why"])
@asynctest
async def test_each_call_of_the_task_in_the_definition_form_records_the_attachment_run(
    row: dict[str, Any],
) -> None:
    definition = EvalDefinition(
        name="attachment",
        dataset=Dataset(cases=[EvalCase(id="c", input=revive(copy.deepcopy(row["input"])))]),
        task=run_attachment_task(row),
        scorers=[ok],
    )
    reporter = MemoryReporter()

    result = await run_eval(definition, reporters=[reporter])

    assert run_attachments(result.cases[0].trials) == [row["value"]]
    assert trial_outcomes(reporter.events) == [row.get("outcome", "pass")]


@pytest.mark.parametrize("row", RUN_ATTACHMENT["cases"], ids=lambda row: row["why"])
@asynctest
async def test_each_run_call_in_the_test_form_records_the_attachment_run(
    row: dict[str, Any],
) -> None:
    reporter = MemoryReporter()
    suite = create_eval_suite(
        eval_settings("attachment", task=run_attachment_task(row)),
        [("c", CaseMarks())],
        reporters=[reporter],
    )
    input_value = revive(copy.deepcopy(row["input"]))

    async def body(test: EvalTestContext) -> None:
        await test.run(input_value)

    error_type = raised_by(row)
    if error_type is None:
        await suite.cases[0].run(body)
    else:
        with pytest.raises(error_type):
            await suite.cases[0].run(body)
    await suite.close()

    values = [
        e["value"] for e in reporter.events if e["type"] == "AttachmentAdded" and e["name"] == "run"
    ]
    assert values == [row["value"]]
    assert trial_outcomes(reporter.events) == [row.get("outcome", "pass")]


# --- trial-outcomes.json -----------------------------------------------------------------------


def test_the_trial_outcomes_fixture_has_rows() -> None:
    assert len(TRIAL_OUTCOMES["cases"]) >= 20


def scorer_of(spec: dict[str, Any], gate: asyncio.Event | None = None) -> Any:
    """The scorer of a `score` step: it returns what the step says, or raises."""

    class Scripted:
        name = spec["name"]
        version = "1"

        async def score(self, case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
            if gate is not None:
                await gate.wait()
            if "throw" in spec:
                raise ScriptedError(spec["throw"])
            if "infrastructure" in spec:
                raise InfrastructureError(spec["infrastructure"])
            if "assertion" in spec:
                raise AssertionError(spec["assertion"])
            if "skip" in spec:
                ctx.skip(spec["skip"])
            return ScoreValue(spec["value"], spec["pass"], spec.get("reason"))

    return Scripted()


def never_settles(spec: dict[str, Any]) -> Any:
    """The scorer of a step that the body does not await: it settles when its trial ends."""

    class Waiting:
        name = spec["name"]
        version = "1"

        async def score(self, case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
            await asyncio.Event().wait()
            return ScoreValue(spec["value"], spec["pass"])

    return Waiting()


async def score_together(step: dict[str, Any], test: EvalTestContext, output: Any) -> None:
    specs = step["calls"]
    gates = [asyncio.Event() for _ in specs]
    completed: list[str] = []

    async def observe(call: Coroutine[Any, Any, Score]) -> None:
        completed.append((await call).name)

    calls = [
        asyncio.create_task(observe(test.score(scorer_of(spec, gate), output)))
        for spec, gate in zip(specs, gates, strict=True)
    ]
    for index in step["complete"]:
        gates[index].set()
        await calls[index]
    assert completed == [specs[index]["name"] for index in step["complete"]]


async def play_step(step: dict[str, Any], test: EvalTestContext, output: Any) -> Any:
    """Runs one step of a scripted body, and returns the output that the next step sees."""
    if "run" in step:
        if step.get("await", True):
            return await test.run(revive(step["run"]))
        # The call takes its input at once, and the body never awaits it.
        test.run(revive(step["run"]))  # type: ignore[unused-coroutine]
    elif "assert" in step:
        raise AssertionError(step["assert"])
    elif "throw" in step:
        raise ScriptedError(step["throw"])
    elif "infrastructure" in step:
        raise InfrastructureError(step["infrastructure"])
    elif "skip" in step:
        test.skip(step["skip"])
    elif "scoreTogether" in step:
        await score_together(step["scoreTogether"], test, output)
    elif "score" in step:
        if step.get("catchSkip", False):
            with pytest.raises(SkipSignal, match=step["score"]["skip"]):
                await test.score(scorer_of(step["score"]), output)
        elif step.get("await", True):
            await test.score(scorer_of(step["score"]), output)
        else:
            test.score(never_settles(step["score"]), output)  # type: ignore[unused-coroutine]
    return output


async def play(steps: list[dict[str, Any]], test: EvalTestContext) -> None:
    """Runs the steps of one trial of a scripted body."""
    output: Any = None
    for step in steps:
        try:
            output = await play_step(step, test, output)
        except Exception:
            if not step.get("catch", False):
                raise


def scripted_body(trials: list[list[dict[str, Any]]]) -> Callable[[EvalTestContext], Any]:
    """The body of a test: trial n runs entry n of `trials`, and the last entry repeats."""
    calls: list[int] = []

    async def body(test: EvalTestContext) -> None:
        calls.append(1)
        await play(trials[min(len(calls), len(trials)) - 1], test)

    return body


@pytest.mark.parametrize("row", TRIAL_OUTCOMES["cases"], ids=lambda row: row["why"])
@asynctest
async def test_a_body_gives_the_trials_the_case_and_the_test_of_the_fixture(
    row: dict[str, Any],
) -> None:
    expected = row["expected"]
    reporter = MemoryReporter()
    marks = row.get("marks", {})
    suite = create_eval_suite(
        settings_of(row.get("policy"), reporters=[reporter]),
        [("case", CaseMarks(skip=marks.get("skip"), xfail=marks.get("xfail")))],
    )

    answer = await _answer(functools.partial(suite.cases[0].run, scripted_body(row["trials"])))
    await suite.close()

    completed = [e for e in reporter.events if e["type"] == "TrialCompleted"]
    assert [
        {
            "outcome": e["outcome"],
            "scores": e["scores"],
            **({"error": f"{e['error']['name']}: {e['error']['message']}"} if "error" in e else {}),
        }
        for e in completed
    ] == [
        {key: value for key, value in trial.items() if key != "errorClass"}
        for trial in expected["trials"]
    ]
    for actual, trial in zip(completed, expected["trials"], strict=True):
        if "errorClass" in trial:
            assert actual.get("errorClass") == trial["errorClass"]
    if "runOk" in expected:
        (terminal,) = [e for e in reporter.events if e["type"] == "RunCompleted"]
        assert terminal["summary"]["ok"] is expected["runOk"]
    (case,) = [e for e in reporter.events if e["type"] == "CaseCompleted"]
    assert {
        "outcome": case["outcome"],
        **({"reason": case["reason"]} if "reason" in case else {}),
        "passes": case["passes"],
        "failures": case["failures"],
        "errors": case["errors"],
    } == expected["case"]
    assert case.get("inputHash") == expected.get("inputHash")
    assert trial_counts(case["passes"], case["failures"], case["errors"]) == expected["counts"]
    assert answer == {key: expected[key] for key in ("report", "error") if key in expected}


async def _answer(run: Callable[[], Any]) -> dict[str, Any]:
    """What the test of a case does, in the words of the fixture."""
    try:
        report = await run()
    except InfrastructureError as error:
        return {"error": {"kind": "infrastructure", "message": str(error)}}
    except AssertionError as error:
        return {"error": {"kind": "failure", "message": str(error)}}
    except Exception as error:
        # A wrong call (`misuse`): the test raises the class of the error that core raised.
        if not is_misuse(error):
            raise
        return {"error": {"kind": "misuse", "message": str(error)}}
    answer: dict[str, Any] = {"status": report.status}
    if report.status == "skip":
        answer["message"] = report.message
    if report.warning is not None:
        answer["warning"] = report.warning
    return {"report": answer}
