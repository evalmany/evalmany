"""Run redaction: `redact` on both eval forms, and `omit_passing_outputs`.

`spec/fixtures/redaction.json` gives the cases, the evidence, the policy and the events that both
languages must record. The other tests pin the rules that the fixture does not: a hook that fails,
what the runner sees, and what stays original. The contract is `spec/redaction.md`.
"""

from __future__ import annotations

import asyncio
import gc
import inspect
import json
import math
import threading
import traceback
import warnings
from collections.abc import Callable, Mapping
from dataclasses import dataclass, replace
from enum import StrEnum
from pathlib import Path
from typing import Any

import pytest

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    RedactionRecord,
    ScoreValue,
    TrialContext,
    console_reporter,
    jsonl_file,
    omit_passing_outputs,
    run_eval,
    scorer,
)
from evalmany.core._errors import is_infrastructure_error, is_misuse
from evalmany.core._events import EventBus
from evalmany.core.adapter import (
    CaseMarks,
    EvalTestContext,
    create_eval_suite,
    create_suite,
    eval_settings,
    start_run,
)
from python.core.tests.redaction_support import (
    FIXTURE,
    MARKER,
    RUN_OPTIONS,
    SENTINEL,
    fixture_eval,
    redact_fixture,
)
from python.core.tests.support import MemoryReporter, asynctest


def matches(actual: Any, expected: Any) -> bool:
    """True when `actual` has everything that `expected` says: an object may have more members."""
    if isinstance(expected, dict):
        return isinstance(actual, dict) and all(
            key in actual and matches(actual[key], value) for key, value in expected.items()
        )
    if isinstance(expected, list):
        return (
            isinstance(actual, list)
            and len(actual) == len(expected)
            and all(matches(a, e) for a, e in zip(actual, expected, strict=True))
        )
    return bool(actual == expected)


def without_stacks(value: Any) -> Any:
    """The value without the `stack` of each error. A Python stack is a traceback, whose frames and
    class names no fixture can give, so a test checks it on its own."""
    if isinstance(value, dict):
        return {
            key: without_stacks(member)
            for key, member in value.items()
            if not (key == "stack" and isinstance(member, str))
        }
    if isinstance(value, list):
        return [without_stacks(member) for member in value]
    return value


class Collector:
    """A reporter that keeps each event itself, not a copy, so that a test can see sharing."""

    def __init__(self) -> None:
        self.events: list[Any] = []

    def on_event(self, event: Any) -> None:
        self.events.append(event)


def whole(events: list[dict[str, Any]]) -> str:
    return json.dumps(events)


def shown(error: BaseException) -> str:
    """What a test runner prints for an error: the error, its causes and its context."""
    return "".join(traceback.format_exception(error))


# --- the shared fixture ----------------------------------------------------------------------


@asynctest
async def test_the_events_match_the_shared_fixture_and_the_hook_runs_once_before_fan_out() -> None:
    baseline = MemoryReporter()
    before = await run_eval(fixture_eval(), reporters=[baseline], **RUN_OPTIONS)
    first, second = MemoryReporter(), MemoryReporter()
    calls: list[RedactionRecord] = []

    def hook(record: RedactionRecord) -> RedactionRecord:
        calls.append(json.loads(json.dumps(record)))
        return redact_fixture(record)

    after = await run_eval(fixture_eval(), reporters=[first, second], redact=hook, **RUN_OPTIONS)

    assert after.reporter_errors == ()
    assert first.events == second.events
    assert len(first.events) == len(FIXTURE["events"])
    for event, expected in zip(first.events, FIXTURE["events"], strict=True):
        assert matches(without_stacks(event), without_stacks(expected)), event["type"]
    assert SENTINEL not in whole(first.events)
    skipped = {"CaseStarted", "TrialStarted", "RunCompleted"}
    assert [call["type"] for call in calls] == [
        event["type"] for event in FIXTURE["events"] if event["type"] not in skipped
    ]
    context = [
        {key: call[key] for key in ("expected", "metadata") if key in call}
        for call in calls
        if call["type"] == "CaseCompleted"
    ]
    assert context == FIXTURE["caseContext"]
    assert after.dataset_hash == before.dataset_hash
    assert first.events[0]["configHash"] == baseline.events[0]["configHash"]
    assert [case.input_hash for case in after.cases] == [case.input_hash for case in before.cases]
    assert [case.outcome for case in after.cases] == ["fail", "error"]
    assert SENTINEL in repr(after.cases)


@asynctest
async def test_a_python_stack_is_a_traceback_with_the_redacted_text() -> None:
    reporter = MemoryReporter()

    await run_eval(fixture_eval(), reporters=[reporter], redact=redact_fixture, **RUN_OPTIONS)

    (trial,) = [
        event
        for event in reporter.events
        if event["type"] == "TrialCompleted" and event["caseId"] == "outage"
    ]
    assert "redacted error" in trial["error"]["stack"]
    assert "redacted cause" in trial["error"]["cause"]["stack"]
    assert SENTINEL not in whole(reporter.events)


# --- a hook that fails -----------------------------------------------------------------------


def trial_eval(**fields: Any) -> EvalDefinition[Any, Any, Any]:
    async def task(input: dict[str, str], ctx: TrialContext) -> dict[str, str]:
        ctx.attach("notes", {"raw": SENTINEL})
        ctx.log(SENTINEL)
        ctx.add_usage(5)
        ctx.trace_id = SENTINEL
        return input

    @scorer(name="pass", version="1")
    def passes(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        return ScoreValue(1.0, passed=True)

    definition = EvalDefinition(
        name="privacy",
        dataset=Dataset(cases=[EvalCase("one", {"secret": SENTINEL})]),
        task=task,
        scorers=[passes],
    )
    return replace(definition, **fields)


def throws(record: RedactionRecord) -> RedactionRecord:
    raise RuntimeError(SENTINEL)


async def _late(record: RedactionRecord) -> RedactionRecord:
    return record


class Returned:
    """What the hook of the test returns, so that the test can look at it afterwards."""

    coroutine: Any = None


def returns_a_coroutine(record: RedactionRecord) -> Any:
    Returned.coroutine = _late(record)
    return Returned.coroutine


BAD_HOOKS: dict[str, Callable[[RedactionRecord], Any]] = {
    "raised error": throws,
    "returned coroutine": returns_a_coroutine,
    "non-finite JSON": lambda record: {**record, "value": math.nan},
    "value that is no JSON": lambda record: {**record, "value": {SENTINEL}},
    "changed attachment name": lambda record: {**record, "name": "other"},
    "changed outcome": lambda record: {**record, "outcome": "fail"},
    "not a record": lambda record: [record],
    "extra field": lambda record: {**record, "extra": 1},
}


@pytest.mark.parametrize("bad", BAD_HOOKS.values(), ids=BAD_HOOKS)
@asynctest
async def test_a_failed_hook_replaces_only_the_affected_attachment(
    bad: Callable[[RedactionRecord], Any],
) -> None:
    reporter = MemoryReporter()

    def hook(record: RedactionRecord) -> Any:
        if record["type"] == "AttachmentAdded" and record["name"] == "run":
            return bad(record)
        return redact_fixture(record)

    run = await run_eval(trial_eval(), reporters=[reporter], redact=hook)

    assert (run.cases[0].outcome, run.cases[0].passes, run.cases[0].errors) == ("pass", 1, 0)
    assert run.summary.ok is False
    assert run.summary.error is not None
    assert (run.summary.error.error_class, run.summary.error.message) == ("misuse", MARKER)
    assert run.summary.usage.input_tokens == 5
    attachments = [event for event in reporter.events if event["type"] == "AttachmentAdded"]
    assert [(event["name"], event["value"]) for event in attachments] == [
        ("notes", {"raw": "redacted"}),
        ("evalmany.log.v1", attachments[1]["value"]),
        ("run", {"input": MARKER, "output": MARKER}),
    ]
    assert attachments[1]["value"]["message"] == "redacted"
    summary = reporter.events[-1]["summary"]
    assert summary == {**summary, "ok": False, "error": {"errorClass": "misuse", "message": MARKER}}
    assert SENTINEL not in whole(reporter.events)


@asynctest
async def test_a_coroutine_that_the_hook_returns_is_closed_and_never_awaited() -> None:
    def hook(record: RedactionRecord) -> Any:
        return returns_a_coroutine(record) if record["type"] == "TrialCompleted" else record

    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        run = await run_eval(trial_eval(), reporters=[MemoryReporter()], redact=hook)
        gc.collect()

    assert inspect.getcoroutinestate(Returned.coroutine) == inspect.CORO_CLOSED
    assert not [warning for warning in caught if "never awaited" in str(warning.message)]
    assert run.summary.error is not None


@asynctest
async def test_an_awaitable_inside_the_returned_data_is_closed_too() -> None:
    leaked = _late({})

    def hook(record: RedactionRecord) -> RedactionRecord:
        return {**record, "value": [leaked]} if record["type"] == "AttachmentAdded" else record

    run = await run_eval(trial_eval(), reporters=[MemoryReporter()], redact=hook)

    assert inspect.getcoroutinestate(leaked) == inspect.CORO_CLOSED
    assert run.summary.error is not None


@asynctest
async def test_a_hook_that_changes_a_verdict_keeps_the_verdict_and_marks_the_evidence() -> None:
    reporter = MemoryReporter()

    def hook(record: RedactionRecord) -> RedactionRecord:
        if record["type"] != "TrialCompleted":
            return record
        return {**record, "scores": [{**score, "pass": False} for score in record["scores"]]}

    result = await run_eval(trial_eval(), reporters=[reporter], redact=hook)

    assert result.cases[0].outcome == "pass"
    assert result.summary.ok is False
    (trial,) = [event for event in reporter.events if event["type"] == "TrialCompleted"]
    assert trial["outcome"] == "pass"
    assert trial["scores"][0]["pass"] is True
    assert trial["traceId"] == ""


@asynctest
async def test_the_hook_gets_a_detached_copy_and_the_event_is_detached_from_the_replacement() -> (
    None
):
    reporter = Collector()
    kept: list[RedactionRecord] = []

    def hook(record: RedactionRecord) -> RedactionRecord:
        if record["type"] == "AttachmentAdded" and record["name"] == "run":
            record["value"]["input"]["secret"] = "public-input"
            record["value"]["output"]["secret"] = "public-output"
            kept.append(record)
        return record

    result = await run_eval(trial_eval(), reporters=[reporter], redact=hook)
    kept[0]["value"]["input"]["secret"] = "changed after return"

    assert result.cases[0].trials[0].attachments[-1].value == {
        "input": {"secret": SENTINEL},
        "output": {"secret": SENTINEL},
    }
    (run_attachment,) = [
        event
        for event in reporter.events
        if event["type"] == "AttachmentAdded" and event["name"] == "run"
    ]
    assert run_attachment["value"] == {
        "input": {"secret": "public-input"},
        "output": {"secret": "public-output"},
    }


def test_an_async_hook_is_refused_when_the_options_are_checked() -> None:
    async def hook(record: RedactionRecord) -> RedactionRecord:
        return record

    with pytest.raises(TypeError, match=r"redact must be a plain function, not an async"):
        create_suite(trial_eval(), redact=hook)  # type: ignore[arg-type]  # the refusal at run time
    with pytest.raises(TypeError, match=r"redact must be a function"):
        create_suite(trial_eval(), redact="not a function")  # type: ignore[arg-type]


@asynctest
async def test_labels_that_change_their_keys_become_markers() -> None:
    reporter = MemoryReporter()

    def hook(record: RedactionRecord) -> RedactionRecord:
        return (
            {**record, "labels": {"other": "public"}} if record["type"] == "RunStarted" else record
        )

    result = await run_eval(
        trial_eval(), reporters=[reporter], labels={"model": SENTINEL}, redact=hook
    )

    assert result.summary.error is not None
    assert reporter.events[0]["labels"] == {"model": MARKER}


@asynctest
async def test_case_and_check_verdicts_survive_failed_policies() -> None:
    reporter = MemoryReporter()

    def hook(record: RedactionRecord) -> RedactionRecord:
        if record["type"] in ("CaseCompleted", "CheckCompleted"):
            raise RuntimeError(SENTINEL)
        return redact_fixture(record)

    result = await run_eval(fixture_eval(), reporters=[reporter], redact=hook)

    cases = [event for event in reporter.events if event["type"] == "CaseCompleted"]
    assert [(event["outcome"], event["reason"]) for event in cases] == [
        ("fail", MARKER),
        ("error", MARKER),
    ]
    assert [(check.name, check.outcome, check.reason) for check in result.checks] == [
        ("coverage", "fail", f"{SENTINEL} check")
    ]
    (check,) = [event for event in reporter.events if event["type"] == "CheckCompleted"]
    assert (check["outcome"], check["reason"], check["data"]) == ("fail", MARKER, MARKER)
    assert result.summary.error is not None
    assert SENTINEL not in whole(reporter.events)


@pytest.mark.parametrize("failing", ["CaseCompleted", "TrialCompleted"])
@asynctest
async def test_a_failed_policy_keeps_the_passing_verdict_and_starts_no_retry(failing: str) -> None:
    def hook(record: RedactionRecord) -> RedactionRecord:
        if record["type"] == failing:
            raise RuntimeError(SENTINEL)
        return record

    result = await run_eval(trial_eval(error_retries=1), reporters=[MemoryReporter()], redact=hook)

    assert result.summary.error is not None
    assert result.cases[0].outcome == "pass"
    assert len(result.cases[0].trials) == 1


@asynctest
async def test_a_programmatic_run_without_reporters_never_calls_the_hook(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The fixture of `conftest.py` gives every run a reporter that checks its events.
    monkeypatch.setattr("evalmany.core._run.EventBus", EventBus)
    calls: list[str] = []

    def hook(record: RedactionRecord) -> RedactionRecord:
        calls.append(record["type"])
        return record

    result = await run_eval(trial_eval(), redact=hook)

    assert calls == []
    assert result.summary.ok is True


@asynctest
async def test_a_suite_calls_the_hook_even_without_reporters() -> None:
    calls: list[str] = []

    def hook(record: RedactionRecord) -> RedactionRecord:
        calls.append(record["type"])
        return record

    suite = create_suite(trial_eval(), redact=hook, reporters=[])
    for test in suite.tests:
        await test.run()
    assert await suite.close() == []

    assert calls == [
        "RunStarted",
        "AttachmentAdded",
        "AttachmentAdded",
        "AttachmentAdded",
        "TrialCompleted",
        "CaseCompleted",
    ]


# --- what the runner sees --------------------------------------------------------------------


@asynctest
async def test_the_failure_that_a_suite_reports_comes_from_the_redacted_evidence() -> None:
    lines: list[str] = []
    suite = create_suite(
        fixture_eval(),
        redact=redact_fixture,
        reporters=[console_reporter(verbose=True, write=lines.append)],
    )
    raised: list[BaseException] = []
    for test in suite.tests:
        try:
            await test.run()
        except Exception as error:
            raised.append(error)
    problems = await suite.close()

    text = "\n".join(map(shown, raised))
    assert "redacted score" in text
    assert "redacted error" in text
    assert "redacted check" in text
    assert "redacted log" in "\n".join(lines)
    assert SENTINEL not in text
    assert SENTINEL not in "\n".join(lines)
    assert SENTINEL not in "\n".join(problems)
    assert [type(error).__name__ for error in raised] == [
        "AssertionError",
        "InfrastructureError",
        "AssertionError",
    ]
    assert is_infrastructure_error(raised[1])
    assert all(error.__cause__ is None and error.__context__ is None for error in raised)


@asynctest
async def test_a_body_that_fails_gives_the_runner_a_message_from_the_redacted_score() -> None:
    @scorer(name="score", version="1")
    def failing(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        return ScoreValue(0.0, passed=False, reason=f"{SENTINEL} assertion")

    def hook(record: RedactionRecord) -> RedactionRecord:
        if record["type"] == "AttachmentAdded":
            return redact_fixture(record)
        if record["type"] != "TrialCompleted":
            return record
        scores = [
            {**score, "reason": "redacted assertion"} if score["name"] == "score" else score
            for score in record["scores"]
        ]
        return {**record, "scores": scores}

    async def task(input: Any, ctx: TrialContext) -> Any:
        return input

    settings = eval_settings("native-body", task=task, reporters=[], redact=hook)
    suite = create_eval_suite(settings, [("one", CaseMarks())])

    async def body(test: EvalTestContext) -> None:
        output = await test.run({"secret": SENTINEL})
        await test.score(failing, output)

    (test,) = suite.cases
    with pytest.raises(AssertionError) as raised:
        await test.run(body)
    await suite.close()

    assert "redacted assertion" in str(raised.value)
    assert SENTINEL not in shown(raised.value)
    assert raised.value.__traceback__ is not None


@pytest.mark.parametrize("invalid", [False, True], ids=["safe error", "invalid hook"])
@asynctest
async def test_the_error_of_filter_keeps_its_class_and_is_redacted(*, invalid: bool) -> None:
    reporter = MemoryReporter()

    def filter_case(case: EvalCase[Any, Any]) -> bool:
        raise InfrastructureError(f"{SENTINEL} filter")

    def hook(record: RedactionRecord) -> RedactionRecord:
        if record["type"] != "Diagnostic":
            return redact_fixture(record)
        if invalid:
            raise RuntimeError(SENTINEL)
        return {**record, "error": {"name": "Error", "message": "safe filter error"}}

    suite = create_suite(trial_eval(), filter=filter_case, reporters=[reporter], redact=hook)
    (test, *_) = suite.tests
    with pytest.raises(BaseException, match=r".") as raised:
        await test.run()
    problems = await suite.close()

    assert is_infrastructure_error(raised.value)
    assert (MARKER if invalid else "safe filter error") in str(raised.value)
    assert SENTINEL not in shown(raised.value)
    assert raised.value.__cause__ is None
    assert raised.value.__context__ is None
    assert any("stopped early by error" in line for line in problems)
    summary = reporter.events[-1]["summary"]
    assert summary["stoppedBy"] == "error"
    assert ("error" in summary) is invalid


@asynctest
async def test_a_misuse_error_of_filter_stays_misuse_after_the_hook() -> None:
    from evalmany.core._errors import misuse

    def filter_case(case: EvalCase[Any, Any]) -> bool:
        raise misuse(TypeError(f"{SENTINEL} wrong call"))

    suite = create_suite(
        trial_eval(), filter=filter_case, reporters=[MemoryReporter()], redact=redact_fixture
    )
    with pytest.raises(BaseException, match="redacted wrong call") as raised:
        await suite.tests[0].run()
    await suite.close()

    assert is_misuse(raised.value)
    assert SENTINEL not in shown(raised.value)


@asynctest
async def test_a_reporter_error_reaches_the_runner_without_its_text() -> None:
    class Failing:
        def on_event(self, event: object) -> None:
            return None

        def close(self) -> None:
            raise RuntimeError(f"{SENTINEL} delivery")

    suite = create_suite(trial_eval(), redact=redact_fixture, reporters=[Failing()])
    for test in suite.tests:
        await test.run()
    problems = await suite.close()

    assert "reporter error: Error: reporter delivery failed" in problems
    assert SENTINEL not in "\n".join(problems)


@asynctest
async def test_a_failed_hook_reaches_the_runner_as_a_run_error() -> None:
    lines: list[str] = []

    def hook(record: RedactionRecord) -> RedactionRecord:
        if record["type"] == "CaseCompleted":
            raise RuntimeError(SENTINEL)
        return record

    suite = create_suite(
        trial_eval(), redact=hook, reporters=[console_reporter(write=lines.append)]
    )
    for test in suite.tests:
        await test.run()
    problems = await suite.close()

    assert f"run error (misuse): {MARKER}" in problems
    assert f"  ! run error (misuse): {MARKER}" in "\n".join(lines)


# --- what the hook reads, and what stays ------------------------------------------------------


@asynctest
async def test_the_hook_can_replace_metrics_and_reads_case_data_that_is_never_recorded() -> None:
    reporter = Collector()
    contexts: list[RedactionRecord] = []

    async def task(input: dict[str, str], ctx: TrialContext) -> dict[str, str]:
        ctx.metric(SENTINEL, 19)
        return input

    def hook(record: RedactionRecord) -> RedactionRecord:
        if record["type"] == "TrialCompleted":
            return {**record, "metrics": {"public": 0}}
        if record["type"] == "CaseCompleted":
            contexts.append(record)
            return {**record, "expected": "replacement", "metadata": {"x": "replacement"}}
        return redact_fixture(record)

    definition = trial_eval(
        task=task,
        dataset=Dataset(
            cases=[
                EvalCase(
                    "one",
                    {"secret": SENTINEL},
                    expected=SENTINEL,
                    metadata={"note": SENTINEL},
                )
            ]
        ),
    )
    result = await run_eval(definition, reporters=[reporter], redact=hook)

    assert result.summary.error is None
    assert (contexts[0]["expected"], contexts[0]["metadata"]) == (SENTINEL, {"note": SENTINEL})
    (trial,) = [event for event in reporter.events if event["type"] == "TrialCompleted"]
    assert trial["metrics"] == {"public": 0}
    (case,) = [event for event in reporter.events if event["type"] == "CaseCompleted"]
    assert "expected" not in case
    assert "metadata" not in case
    assert SENTINEL not in whole(
        [event for event in reporter.events if event["type"] != "RunStarted"]
    )


@asynctest
async def test_a_trial_that_skips_keeps_its_evidence_private_and_is_not_unskipped() -> None:
    async def task(input: Any, ctx: TrialContext) -> None:
        ctx.log(SENTINEL)
        ctx.skip(SENTINEL)

    definition = trial_eval(task=task)
    reporter = MemoryReporter()
    ran = await run_eval(definition, reporters=[reporter], redact=redact_fixture)

    assert ran.cases[0].outcome == "skip"
    assert "TrialCompleted" not in reporter.types()
    assert SENTINEL not in whole(reporter.events)

    rejected_reporter = MemoryReporter()

    def hook(record: RedactionRecord) -> RedactionRecord:
        if record["type"] == "AttachmentAdded" and record["name"] == "evalmany.log.v1":
            raise RuntimeError(SENTINEL)
        return redact_fixture(record)

    rejected = await run_eval(definition, reporters=[rejected_reporter], redact=hook)

    assert (rejected.cases[0].outcome, rejected.cases[0].trials) == ("skip", ())
    assert rejected.summary.error is not None
    logs = [
        event["value"] for event in rejected_reporter.events if event["type"] == "AttachmentAdded"
    ]
    assert logs[-1]["message"] == MARKER
    assert SENTINEL not in whole(rejected_reporter.events)


@asynctest
async def test_a_failed_hook_on_a_case_skipped_before_it_started_keeps_the_structure() -> None:
    reporter = MemoryReporter()

    def hook(record: RedactionRecord) -> RedactionRecord:
        if record["type"] == "CaseCompleted":
            raise RuntimeError(SENTINEL)
        return record

    definition = trial_eval(
        dataset=Dataset(cases=[EvalCase("skip", {"secret": SENTINEL}, skip=SENTINEL)])
    )
    result = await run_eval(definition, reporters=[reporter], redact=hook)

    assert reporter.types() == ["RunStarted", "CaseCompleted", "RunCompleted"]
    assert reporter.events[1]["outcome"] == "skip"
    assert reporter.events[1]["reason"] == MARKER
    assert (reporter.events[1]["passes"], reporter.events[1]["failures"]) == (0, 0)
    assert result.cases[0].reason == SENTINEL
    assert result.summary.error is not None


@dataclass
class Played:
    events: str
    inputs: str


@asynctest
async def test_an_identity_hook_leaves_the_events_and_the_checks_unchanged() -> None:
    """A run with a hook that returns each record writes the same events as a run without one,
    and its set check sees the same results."""
    assert await _play(lambda record: record) == await _play(None)


async def _play(redact: Callable[[RedactionRecord], RedactionRecord] | None) -> Played:
    reporter = Collector()
    seen: list[str] = []

    class Inputs:
        name = "compare evidence"

        def evaluate(self, results: Any) -> ScoreValue:
            rows = [[[a.name, a.value] for a in result.trials[0].attachments] for result in results]
            seen.append(json.dumps(_without(rows, ("offsetMs",))))
            return ScoreValue(1.0, passed=True)

    definition = trial_eval(checks=[Inputs()])
    await run_eval(definition, reporters=[reporter], redact=redact, labels={"a": "b"})

    def stable(value: Any) -> str:
        return json.dumps(
            [_without(event, ("runId", "time", "durationMs", "offsetMs")) for event in value]
        )

    return Played(stable(reporter.events), "".join(seen))


def _without(value: Any, names: tuple[str, ...]) -> Any:
    if isinstance(value, dict):
        return {key: _without(member, names) for key, member in value.items() if key not in names}
    if isinstance(value, list):
        return [_without(member, names) for member in value]
    return value


@asynctest
async def test_an_ordinary_attachment_is_published_even_if_the_run_closes_first() -> None:
    entered = asyncio.Event()
    leave = asyncio.Event()

    async def task(input: Any, ctx: TrialContext) -> Any:
        ctx.attach("notes", SENTINEL)
        entered.set()
        await leave.wait()
        return input

    reporter = MemoryReporter()
    calls: list[str] = []

    def hook(record: RedactionRecord) -> RedactionRecord:
        calls.append(record["type"])
        return redact_fixture(record)

    run = await start_run(trial_eval(task=task), reporters=[reporter], redact=hook)
    pending = asyncio.ensure_future(run.run_case(run.cases[0]))
    await entered.wait()
    await run.finish()
    leave.set()
    await pending

    assert reporter.types() == [
        "RunStarted",
        "CaseStarted",
        "TrialStarted",
        "AttachmentAdded",
        "RunCompleted",
    ]
    assert reporter.events[3]["value"] == "redacted"
    assert calls == ["RunStarted", "AttachmentAdded"]


@asynctest
async def test_concurrent_identity_history_keeps_the_order_of_ordinary_attachments(
    tmp_path: Path,
) -> None:
    async def history(
        name: str, redact: Callable[[RedactionRecord], RedactionRecord] | None
    ) -> list[dict[str, Any]]:
        a, b, after_a, b_done = (asyncio.Event() for _ in range(4))

        class Release:
            async def on_event(self, event: Mapping[str, Any]) -> None:
                if event["type"] == "CaseCompleted" and event["caseId"] == "b":
                    b_done.set()

        async def task(value: str, ctx: TrialContext) -> str:
            if value == "a":
                ctx.attach("notes", "a-1")
                a.set()
                await b.wait()
                ctx.attach("notes", "a-2")
                after_a.set()
                await b_done.wait()
            else:
                await a.wait()
                ctx.attach("notes", "b-1")
                b.set()
                await after_a.wait()
            return value

        path = tmp_path / name
        definition = replace(
            trial_eval(task=task), dataset=Dataset(cases=[EvalCase("a", "a"), EvalCase("b", "b")])
        )
        await run_eval(
            definition, concurrency=2, redact=redact, reporters=[jsonl_file(path=path), Release()]
        )
        return [
            _without(json.loads(line), ("time", "runId", "durationMs"))
            for line in path.read_text(encoding="utf-8").splitlines()
        ]

    plain = await history("plain.jsonl", None)
    redacted = await history("redacted.jsonl", lambda record: record)
    assert [event["value"] for event in redacted if event.get("name") == "notes"] == [
        "a-1",
        "b-1",
        "a-2",
    ]
    for name in ("ordinary", "run"):
        assert json.dumps(
            [event for event in redacted if (event.get("name") == "run") == (name == "run")]
        ) == json.dumps(
            [event for event in plain if (event.get("name") == "run") == (name == "run")]
        )
    for index, event in enumerate(redacted):
        if event.get("name") == "run":
            assert redacted[index + 1]["type"] == "TrialCompleted"
            assert redacted[index + 1]["caseId"] == event["caseId"]


@asynctest
async def test_slow_attachment_policy_does_not_hold_the_trial_lock() -> None:
    loop = asyncio.get_running_loop()
    ready = asyncio.Event()
    entered, inspected = threading.Event(), threading.Event()
    contexts: dict[str, TrialContext] = {}

    def inspect_other_trial() -> None:
        # These timeouts are deadlock guards, not a runtime bound for a successful call.
        assert entered.wait(2)
        assert contexts["a"].spans == ()
        inspected.set()

    async def task(value: str, ctx: TrialContext) -> str:
        contexts[value] = ctx
        if value == "a":
            await ready.wait()
            ctx.attach("notes", value)
        else:
            ready.set()
            await loop.run_in_executor(None, inspect_other_trial)
        return value

    def hook(record: RedactionRecord) -> RedactionRecord:
        if record.get("name") == "notes":
            entered.set()
            assert inspected.wait(2), "the other trial could not read the context"
        return record

    definition = replace(
        trial_eval(task=task), dataset=Dataset(cases=[EvalCase("a", "a"), EvalCase("b", "b")])
    )
    result = await run_eval(definition, reporters=[MemoryReporter()], redact=hook, concurrency=2)
    assert result.summary.ok


@asynctest
async def test_identity_hook_receives_plain_labels_and_preserves_reporter_span_type() -> None:
    class Tag(StrEnum):
        VALUE = "example"

    async def task(value: str, ctx: TrialContext) -> str:
        ctx.trace_id = Tag.VALUE
        ctx.span({"name": Tag.VALUE, "spanId": "one", "status": "ok", "attributes": {}})
        return value

    def identity(record: RedactionRecord) -> RedactionRecord:
        if record["type"] == "RunStarted":
            assert type(record["labels"]["model"]) is str
        if record["type"] == "TrialCompleted":
            assert type(record["traceId"]) is str
        return record

    spans = []
    for policy in (None, identity):
        reporter = MemoryReporter()
        result = await run_eval(
            trial_eval(task=task), reporters=[reporter], redact=policy, labels={"model": Tag.VALUE}
        )
        assert result.summary.ok
        completed = next(event for event in reporter.events if event["type"] == "TrialCompleted")
        assert type(completed["spans"]) is list
        spans.append(completed["spans"])
    assert spans[0] == spans[1]


@pytest.mark.parametrize("cancel", [False, True])
@asynctest
async def test_masks_cancelled_hook_and_awaitable_dict_replacements(*, cancel: bool) -> None:
    class AwaitableDict(dict[str, str]):
        def __await__(self) -> Any:
            raise AssertionError("never await a redaction replacement")

    reporter = MemoryReporter()

    def hook(record: RedactionRecord) -> RedactionRecord:
        if record["type"] == "AttachmentAdded":
            if cancel:
                raise asyncio.CancelledError(SENTINEL)
            return {**record, "value": AwaitableDict(private=SENTINEL)}
        return redact_fixture(record)

    result = await run_eval(trial_eval(), reporters=[reporter], redact=hook)
    assert result.cases[0].outcome == "pass"
    assert result.summary.error is not None
    assert SENTINEL not in whole(reporter.events)


@pytest.mark.parametrize("interruption", [KeyboardInterrupt, SystemExit])
@asynctest
async def test_hook_interrupts_propagate(interruption: type[BaseException]) -> None:
    def hook(record: RedactionRecord) -> RedactionRecord:
        raise interruption("stop")

    with pytest.raises(interruption, match="stop"):
        await run_eval(trial_eval(), reporters=[MemoryReporter()], redact=hook)


@asynctest
async def test_uses_the_validator_snapshot_for_replacement_spans() -> None:
    reporter = MemoryReporter()

    def hook(record: RedactionRecord) -> RedactionRecord:
        if record["type"] == "TrialCompleted":
            return {
                **record,
                "spans": [
                    {
                        "name": "safe",
                        "spanId": "one",
                        "status": "ok",
                        "attributes": {},
                        "start": None,
                    }
                ],
            }
        return redact_fixture(record)

    await run_eval(trial_eval(), reporters=[reporter], redact=hook)
    completed = next(event for event in reporter.events if event["type"] == "TrialCompleted")
    assert list(completed["spans"]) == [
        {"name": "safe", "spanId": "one", "status": "ok", "attributes": {}}
    ]


@asynctest
async def test_expected_context_reuses_the_value_that_was_hashed() -> None:
    class Expected(dict[str, int]):
        reads: dict[str, int]

        def __init__(self) -> None:
            super().__init__(a=0, b=0)
            self.reads = {}

        def __getitem__(self, key: str) -> int:
            self.reads[key] = self.reads.get(key, 0) + 1
            return sum(self.reads.values())

    contexts: list[Any] = []

    def hook(record: RedactionRecord) -> RedactionRecord:
        if record["type"] == "CaseCompleted":
            contexts.append(record["expected"])
        return record

    digests: list[str] = []
    for policy in (None, hook):
        value = Expected()
        definition = replace(trial_eval(), dataset=Dataset(cases=[EvalCase("one", "input", value)]))
        result = await run_eval(definition, reporters=[MemoryReporter()], redact=policy)
        assert result.summary.ok
        assert value.reads == {"a": 1, "b": 1}
        digests.append(result.dataset_hash)
    assert digests[0] == digests[1]
    assert contexts == [{"a": 1, "b": 2}]


# --- the one policy that core ships ----------------------------------------------------------


@pytest.mark.parametrize(
    "row", FIXTURE["capCases"], ids=lambda row: f"{row['outcome']}-{row.get('maxChars')}"
)
def test_omit_passing_outputs_follows_the_shared_cases(row: dict[str, Any]) -> None:
    record = {
        "type": "AttachmentAdded",
        "name": "run",
        "value": row["value"],
        "outcome": row["outcome"],
    }

    shown_record = omit_passing_outputs(row.get("maxChars"))(record)

    assert shown_record == {**record, "value": row["expected"]}


def test_omit_passing_outputs_touches_only_the_output_of_the_run_attachment() -> None:
    hook = omit_passing_outputs(max_chars=1)
    other = {
        "type": "AttachmentAdded",
        "name": "notes",
        "value": {"output": "long"},
        "outcome": "fail",
    }
    absent = {
        "type": "AttachmentAdded",
        "name": "run",
        "value": {"input": "long"},
        "outcome": "pass",
    }
    case = {"type": "CaseCompleted", "reason": "a long reason"}

    assert hook(other) == other
    assert hook(absent) == absent
    assert hook(case) == case


@pytest.mark.parametrize("max_chars", [-1, 1.5, math.nan, math.inf, True, "3", 2**53])
def test_omit_passing_outputs_refuses_an_invalid_cap(max_chars: Any) -> None:
    with pytest.raises(ValueError, match="max_chars must be a non-negative integer"):
        omit_passing_outputs(max_chars)


def test_omit_passing_outputs_accepts_a_whole_float_cap() -> None:
    record = {
        "type": "AttachmentAdded",
        "name": "run",
        "value": {"output": "abc"},
        "outcome": "fail",
    }

    cap: Any = 2.0  # `int` in the signature: a whole float counts as the int, as in every option
    assert omit_passing_outputs(cap)(record)["value"] == {"output": "ab… [original length: 3]"}


@asynctest
async def test_the_output_of_a_passing_trial_is_omitted_in_the_file_and_a_failing_one_stays(
    tmp_path: Path,
) -> None:
    @scorer(name="check", version="1")
    def check(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        passed = output == "correct"
        return ScoreValue(float(passed), passed)

    definition = EvalDefinition(
        name="omit-recorded-output",
        dataset=Dataset(cases=[EvalCase("pass", "correct"), EvalCase("fail", "wrong")]),
        task=lambda text: text,
        scorers=[check],
    )

    result = await run_eval(
        definition, reporters=[jsonl_file(dir=tmp_path)], redact=omit_passing_outputs()
    )

    assert result.reporter_errors == ()
    (file,) = tmp_path.glob("*.jsonl")
    rows = [json.loads(line) for line in file.read_text("utf-8").splitlines()]
    values = {
        row["caseId"]: row["value"]
        for row in rows
        if row["type"] == "AttachmentAdded" and row["name"] == "run"
    }
    assert values == {
        "pass": {"input": "correct", "output": "[output omitted]"},
        "fail": {"input": "wrong", "output": "wrong"},
    }
