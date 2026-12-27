"""Regression tests for core contracts not covered by the scripted run fixtures."""

from __future__ import annotations

import asyncio
import copy
import gc
import json
import pickle
import re
import time
import weakref
from functools import partial
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    ScoreValue,
    TokenUsage,
    TrialContext,
    rate,
    read_cases,
    run_eval,
    scorer,
    wilson,
    with_usage,
)
from evalmany.core._errors import error_class, is_misuse
from evalmany.core._events import Event, EventBus
from evalmany.core._hashing import input_hash
from evalmany.core._logs import format_logs, is_log_entry
from evalmany.core._report import _first_line
from evalmany.core._reporters import jsonl_file
from evalmany.core._score import parse_score
from evalmany.core._trial import DefinitionProgram, Executed, _RunGuard, run_trial
from evalmany.core._validate import check_definition
from evalmany.core.adapter import CaseMarks, create_eval_suite, eval_settings, start_run
from python.core.tests.log_fixtures import attachments, lines
from python.core.tests.support import (
    MemoryReporter,
    asynctest,
    equals,
    nested,
    nothing,
    read_spec,
    revive,
    single_case_eval,
)


@pytest.mark.parametrize(
    ("method", "row"),
    [
        (method, row)
        for method in ("metric", "skip")
        for row in read_spec("fixtures/event-values.json")[method]
    ],
)
@asynctest
async def test_invalid_context_arguments_reach_run_completed(
    method: str, row: dict[str, Any], tmp_path: Path
) -> None:
    value = row["name" if method == "metric" else "reason"]

    async def task(_: str, ctx: TrialContext) -> str:
        if method == "metric":
            ctx.metric(value, 1.5)
        else:
            ctx.skip(value)
        return "right"

    result = await run_eval(single_case_eval(task), reporters=[jsonl_file(dir=tmp_path)])
    assert result.cases[0].outcome == "error"
    assert result.cases[0].reason == "TypeError: " + row["error"]
    assert result.reporter_errors == ()
    assert not result.summary.ok
    (file,) = tmp_path.glob("*.jsonl")
    assert json.loads(file.read_text("utf-8").splitlines()[-1])["type"] == "RunCompleted"


@pytest.mark.parametrize("reason", [5, None, {}, ValueError("setup failed")])
@asynctest
async def test_test_form_rejects_non_string_skip(reason: Any) -> None:
    reporter = MemoryReporter()
    suite = create_eval_suite(
        eval_settings("skip misuse", task=lambda value: value, reporters=[reporter]),
        [("a", CaseMarks())],
    )

    async def body(ctx: Any) -> None:
        ctx.skip(reason)

    with pytest.raises(TypeError) as caught:
        await suite.cases[0].run(body)
    assert is_misuse(caught.value)
    assert "ctx.skip: reason must be a string" in str(caught.value)
    await suite.close()
    assert reporter.types()[-1] == "RunCompleted"


@asynctest
async def test_task_group_outage_is_infrastructure() -> None:
    async def outage() -> None:
        raise ConnectionError("offline")

    async def task(_: str) -> str:
        async with asyncio.TaskGroup() as group:
            group.create_task(outage())
        return "right"

    result = await run_eval(single_case_eval(task))
    assert result.cases[0].outcome == "error"
    assert result.cases[0].failures == 0
    assert error_class(ExceptionGroup("quality", [ValueError("wrong")])) == "fail"


def test_exception_group_uses_the_existing_depth_and_value_bounds() -> None:
    within = ExceptionGroup("within", [ValueError()] * 62 + [ConnectionError()])
    beyond = ExceptionGroup("beyond", [ValueError()] * 63 + [ConnectionError()])
    assert error_class(within) == "error"
    assert error_class(beyond) == "fail"
    wrapped: Exception = ConnectionError()
    for _ in range(3):
        wrapped = ExceptionGroup("wrapper", [wrapped])
    assert error_class(wrapped) == "error"
    assert error_class(ExceptionGroup("too deep", [wrapped])) == "fail"


@pytest.mark.parametrize(
    "copy_result",
    [copy.copy, copy.deepcopy, lambda value: pickle.loads(pickle.dumps(value))],
)
@asynctest
async def test_results_with_span_snapshots_can_be_copied(copy_result: Any) -> None:
    async def task(_: str, ctx: TrialContext) -> str:
        ctx.span(
            {
                "name": "tool",
                "spanId": "s",
                "attributes": {"nested": [1, {"x": True}]},
                "status": "ok",
            }
        )
        return "right"

    events: list[Event] = []

    class Recorder:
        def on_event(self, event: Event) -> None:
            events.append(event)

    result = await run_eval(single_case_eval(task), reporters=[Recorder()])
    duplicate = copy_result(result)
    original_span = result.cases[0].trials[0].spans[0]
    assert duplicate.cases[0].trials[0].spans[0] == original_span
    copied_span = copy_result(original_span)
    assert copied_span == original_span
    copied_span["name"] = "changed"
    assert original_span["name"] == "tool"
    original_span["name"] = "changed view"
    recorded = next(e for e in events if e["type"] == "TrialCompleted")
    assert recorded["spans"][0]["name"] == "tool"
    assert recorded["spans"][0]["attributes"] == {"nested": [1, {"x": True}]}


@asynctest
async def test_run_result_does_not_retain_failed_frame_locals() -> None:
    class Local:
        pass

    references: list[weakref.ReferenceType[Local]] = []

    async def fails(value: str) -> str:
        local = Local()
        references.append(weakref.ref(local))
        raise ConnectionError(value)

    result = await run_eval(single_case_eval(fails, trials=3, error_retries=1))
    gc.collect()
    assert references
    assert all(reference() is None for reference in references)
    assert all(trial.exception is None for trial in result.cases[0].trials)
    assert all(trial.error is not None and trial.error.stack for trial in result.cases[0].trials)


@pytest.mark.parametrize(
    "row", read_spec("fixtures/usage-calls.json")["cases"], ids=lambda row: row["why"]
)
@asynctest
async def test_usage_call_fixture(row: dict[str, Any]) -> None:
    vocabulary = {
        "inputTokens": "input_tokens",
        "outputTokens": "output_tokens",
        "cachedInputTokens": "cached_input_tokens",
        "reasoningTokens": "reasoning_tokens",
        "cost": "cost",
    }

    def add(ctx: TrialContext, calls: list[dict[str, Any]]) -> None:
        for usage in calls:
            ctx.add_usage(**{vocabulary[name]: value for name, value in usage.items()})

    async def task(_: str, ctx: TrialContext) -> str:
        add(ctx, row["task"])
        return "right"

    @scorer(name="usage", version="1")
    async def scores(case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
        add(ctx, row["scorers"])
        return ScoreValue(1, passed=True)

    reporter = MemoryReporter()
    result = await run_eval(single_case_eval(task, scorers=[scores]), reporters=[reporter])
    trial = next(event for event in reporter.events if event["type"] == "TrialCompleted")
    assert trial.get("usage") == row["usage"]
    assert trial.get("usageBy") == row["usageBy"]
    assert reporter.events[-1]["summary"].get("usageBy") == row["usageBy"]
    assert result.summary.usage.input_tokens == (row["usage"] or {}).get("inputTokens", 0)


@pytest.mark.parametrize(
    "row", read_spec("fixtures/log-bounds.json")["format"], ids=lambda row: row["why"]
)
def test_log_bounds_fixture(row: dict[str, Any]) -> None:
    assert format_logs(attachments(row["groups"])) == lines(row["lines"])


@pytest.mark.parametrize(
    "place",
    ["metric", "input_tokens", "output_tokens", "cached_input_tokens", "reasoning_tokens", "cost"],
)
def test_numbers_beyond_doubles_are_misuse(place: str) -> None:
    ctx = TrialContext("a", 1, nothing)
    call = (
        partial(ctx.metric, "huge", 10**400)
        if place == "metric"
        else partial(ctx.add_usage, **{place: 10**400})
    )
    with pytest.raises(ValueError, match="Infinity") as caught:
        call()
    assert is_misuse(caught.value)
    assert "Infinity" in str(caught.value)


def test_set_checks_and_log_readers_refuse_numbers_beyond_doubles() -> None:
    assert (
        parse_score(ScoreValue(10**400, passed=True), "finite")
        == "value Infinity; it must be a finite number"
    )
    for field in ("sequence", "offsetMs"):
        assert not is_log_entry({"sequence": 1, "offsetMs": 0, "message": "x", field: 10**400})


def _invalid_message_call(row: dict[str, Any]) -> None:
    if row["call"] == "metric":
        TrialContext("a", 1, nothing).metric(row["name"], row["value"])
    elif row["call"] == "rateThreshold":
        rate(row["name"]).at_least(row["value"])
    elif row["call"] == "rateOver":
        rate(row["name"], over=row["value"])
    elif row["call"] == "rateName":
        rate(row["value"], where=row["where"], over=row["over"])
    else:
        wilson(row["passes"], row["n"])


@pytest.mark.parametrize("row", read_spec("fixtures/core-messages.json")["cases"])
def test_messages_describe_names_and_values(row: dict[str, Any]) -> None:
    row = revive(row)
    error_type = TypeError if row["call"] == "rateName" else ValueError
    with pytest.raises(error_type, match=re.escape(row["error"])) as caught:
        _invalid_message_call(row)
    assert str(caught.value) == row["error"]


@asynctest
async def test_duplicate_started_case_describes_its_id() -> None:
    definition = EvalDefinition(
        name="quoted",
        dataset=Dataset(cases=[EvalCase(id='a"b', input="in", expected="right")]),
        task=lambda value: "right",
        scorers=single_case_eval(lambda value: value).scorers,
    )
    run = await start_run(definition)
    await run.run_case(definition.dataset.cases[0])
    with pytest.raises(RuntimeError) as caught:
        await run.run_case(definition.dataset.cases[0])
    assert str(caught.value) == f'case "a\\"b" already started in run {run.id}'
    await run.finish()


@pytest.mark.parametrize("row", read_spec("fixtures/read-cases/errors.json")["extensions"])
def test_case_reader_extension_errors(row: dict[str, Any]) -> None:
    with pytest.raises(TypeError) as caught:
        read_cases(row["path"])
    assert str(caught.value) == row["message"].replace("{fn}", "read_cases")


@pytest.mark.parametrize("row", read_spec("fixtures/read-cases/errors.json")["unreadable"])
def test_case_reader_io_errors(row: dict[str, Any], tmp_path: Path) -> None:
    file = tmp_path / (row["entry"] + row["suffix"])
    if row["entry"] == "directory":
        file.mkdir()
    with pytest.raises(OSError, match="cannot read the file") as caught:
        read_cases(file)
    assert str(caught.value) == row["message"].replace("{file}", str(file))
    assert caught.value.__cause__ is not None


@pytest.mark.parametrize("row", read_spec("fixtures/scenarios/trial-deadline.json")["boundary"])
@pytest.mark.parametrize("resume_delay_ms", [0, 100, None], ids=["settle", "late resume", "wake"])
@asynctest
async def test_trial_deadline_boundary(
    row: dict[str, Any], resume_delay_ms: int | None, monkeypatch: pytest.MonkeyPatch
) -> None:
    import evalmany.core._trial as trial_module

    clock = SimpleNamespace(now=0.0)
    monkeypatch.setattr(trial_module, "time", SimpleNamespace(perf_counter=lambda: clock.now))
    wait = asyncio.wait
    entered = asyncio.Event()
    release = asyncio.Event()
    woke = False

    async def resume_later(*args: Any, **kwargs: Any) -> Any:
        nonlocal woke
        trial_wait = kwargs.get("return_when") == asyncio.FIRST_COMPLETED
        if trial_wait and resume_delay_ms is None and not woke:
            await entered.wait()
            clock.now = row["elapsedMs"] / 1000
            woke = True
            release.set()
            return set(), set(args[0])
        result = await wait(*args, **kwargs)
        # Another case can delay the coordinator after settlement.
        if trial_wait and resume_delay_ms is not None:
            clock.now += resume_delay_ms / 1000
        return result

    monkeypatch.setattr(asyncio, "wait", resume_later)

    calls: list[str] = []

    async def task(value: str) -> str:
        if resume_delay_ms is None:
            entered.set()
            await release.wait()
        clock.now = row["elapsedMs"] / 1000
        return value

    @scorer(name="boundary", version="1")
    async def passing(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
        calls.append(case.id)
        ctx.add_usage(1, 0)
        return ScoreValue(1, passed=True)

    case = EvalCase(id="a", input="x")
    definition = EvalDefinition(
        name="boundary", dataset=Dataset(cases=[case]), task=task, scorers=[passing]
    )
    program = DefinitionProgram(check_definition(definition), case)

    bus = EventBus("boundary", [])
    end = await run_trial(case_id="a", program=program, trial=1, timeout_ms=50, bus=bus, origin=0)
    assert end.skip is None
    result = end.result
    assert result.outcome == row["outcome"]
    assert len(calls) == row["scorerCalls"]
    if not calls:
        assert result.usage is None
    if row["outcome"] == "error":
        assert result.error is not None
        assert result.error.message == "trial timed out after 50 ms"
    await bus.close()


@pytest.mark.parametrize("row", read_spec("fixtures/trial-guard-order.json")["rows"])
@asynctest
async def test_trial_keeps_work_that_settled_before_the_guard(
    row: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    import evalmany.core._trial as trial_module

    class ScriptedError(InfrastructureError):
        pass

    fixture = read_spec("fixtures/trial-guard-order.json")
    loop = asyncio.get_running_loop()
    guard = _RunGuard()
    clock = SimpleNamespace(now=0.0)
    cuts: list[str] = []
    monkeypatch.setattr(trial_module, "time", SimpleNamespace(perf_counter=lambda: clock.now))

    def fire() -> None:
        clock.now = row.get("guardMs", 10) / 1000
        guard.halt("maxErrors", fixture["reason"])

    class Program:
        async def execute(self, ctx: TrialContext) -> Executed:
            if row["order"][0] == "guard":
                fire()
            else:
                # The callback fires after the work settles, before the runner resumes.
                loop.call_soon(fire)
            if row["work"] == "hang":
                await asyncio.Event().wait()
            fallback = 11 if row["order"][0] == "guard" else 5
            clock.now = max(clock.now, row.get("settleMs", fallback) / 1000)
            if row["work"] == "error":
                raise ScriptedError("scripted error")
            return Executed(())

        def input_hash(self) -> None:
            return None

    bus = EventBus("guard", [])
    end = await run_trial(
        case_id="a",
        program=Program(),
        trial=1,
        timeout_ms=row.get("timeoutMs", 1_000),
        bus=bus,
        guard=guard,
        on_stop=lambda: cuts.append("cut"),
        origin=0,
    )
    assert end.skip is None
    result = end.result
    assert result.outcome == row["outcome"]
    assert len(cuts) == row.get("guardCuts", int(row["order"][0] == "guard"))
    if "error" in row:
        assert result.error is not None
        assert f"{result.error.name}: {result.error.message}" == row["error"]
    else:
        assert result.error is None
    await bus.close()


@pytest.mark.parametrize("row", read_spec("fixtures/trial-guard-order.json")["dispatch"])
@pytest.mark.parametrize("worker", [False, True])
@asynctest
async def test_dispatch_and_guard_use_one_cut(row: dict[str, Any], *, worker: bool) -> None:
    now = 0.0
    provider_calls: list[str] = []
    cuts: list[str] = []
    reason = read_spec("fixtures/trial-guard-order.json")["reason"]
    guard = _RunGuard()

    def fire() -> None:
        nonlocal now
        now = row["guardMs"] / 1000
        guard.halt("maxErrors", reason)

    def provider(value: str) -> str:
        provider_calls.append(value)
        return value

    async def async_provider(value: str) -> str:
        return provider(value)

    wrapped = with_usage(provider if worker else async_provider, lambda _: TokenUsage(1))

    class Program:
        async def execute(self, ctx: TrialContext) -> Executed:
            nonlocal now
            if row["guardFirst"]:
                fire()
            now = row["dispatchMs"] / 1000
            try:
                await wrapped("a", ctx)
            finally:
                if not row["guardFirst"]:
                    fire()
            return Executed(())

        def input_hash(self) -> None:
            return None

    bus = EventBus("guard-dispatch-order", [])
    end = await run_trial(
        case_id="a",
        program=Program(),
        trial=1,
        timeout_ms=row["timeoutMs"],
        bus=bus,
        guard=guard,
        on_stop=lambda: cuts.append("cut"),
        origin=0,
        clock=lambda: now,
    )
    assert end.result.outcome == "error"
    error = end.result.error
    assert error is not None
    assert f"{error.name}: {error.message}" == row["error"]
    assert len(cuts) == row["guardCuts"]
    assert provider_calls == []
    await bus.close()


@asynctest
async def test_guard_between_task_and_scorer_does_not_start_the_scorer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import evalmany.core._trial as trial_module

    guard = _RunGuard()
    calls: list[str] = []
    clock = SimpleNamespace(now=1.0)
    monkeypatch.setattr(trial_module, "time", SimpleNamespace(perf_counter=lambda: clock.now))

    async def task(value: str) -> str:
        guard.halt("maxErrors", "guard fired")
        clock.now = 3.0
        return value

    @scorer(name="judge", version="1")
    async def judge(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
        calls.append(case.id)
        ctx.add_usage(100, 100)
        return ScoreValue(1, passed=True)

    case = EvalCase(id="a", input="x")
    definition = EvalDefinition(
        name="guard", dataset=Dataset(cases=[case]), task=task, scorers=[judge]
    )
    bus = EventBus("guard", [])
    end = await run_trial(
        case_id="a",
        program=DefinitionProgram(check_definition(definition), case),
        trial=1,
        timeout_ms=10_000,
        bus=bus,
        guard=guard,
        origin=0,
    )
    assert end.skip is None
    result = end.result
    assert result.outcome == "error"
    assert result.error is not None
    assert result.error.name == "AbortError"
    assert result.usage is None
    assert calls == []
    await bus.close()


@pytest.mark.parametrize("yields", range(13))
@asynctest
async def test_guard_flag_only_marks_work_that_was_cut(yields: int) -> None:
    async def task(text: str) -> str:
        if text == "error":
            for _ in range(yields):
                await asyncio.sleep(0)
            raise InfrastructureError("scripted error")
        return text

    @scorer(name="pass", version="1")
    async def passing(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
        return ScoreValue(1, passed=True)

    definition = EvalDefinition(
        name="guard ordering",
        dataset=Dataset(cases=[EvalCase(id="a", input="pass"), EvalCase(id="b", input="error")]),
        task=task,
        scorers=[passing],
    )
    result = await run_eval(definition, concurrency=2, max_errors=1)
    first = result.cases[0]
    if first.outcome == "pass":
        assert result.summary.stopped_by is None
    else:
        assert first.outcome == "error"
        error = first.trials[0].error
        assert error is not None
        assert error.name == "AbortError"
        assert error.message == "error limit of 1 reached"
        assert result.summary.stopped_by == "maxErrors"


@asynctest
async def test_deadline_wins_when_cancelled_task_returns() -> None:
    fixture = read_spec("fixtures/scenarios/trial-deadline.json")
    expected = fixture["returnOnCancellation"]
    cancelled = False
    scorer_calls = 0

    async def task(_: str) -> str:
        nonlocal cancelled
        try:
            # The real trial timer cancels this task; no duration is asserted.
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cancelled = True
        return "wrong"

    @scorer(name="reject", version="1")
    async def reject(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
        nonlocal scorer_calls
        scorer_calls += 1
        return ScoreValue(0, passed=False)

    result = await run_eval(
        single_case_eval(task, scorers=[reject]),
        trial_timeout_ms=fixture["options"]["trialTimeoutMs"],
    )
    trial = result.cases[0].trials[0]
    assert cancelled
    assert scorer_calls == 0
    assert trial.outcome == expected["outcome"]
    assert trial.error_class == expected["errorClass"]
    assert trial.error is not None
    assert trial.error.name == expected["errorName"]
    assert list(trial.scores) == expected["scores"]
    assert result.summary.ok is expected["ok"]


@asynctest
async def test_blocking_test_body_obeys_the_trial_deadline() -> None:
    fixture = read_spec("fixtures/scenarios/trial-deadline.json")
    reporter = MemoryReporter()
    suite = create_eval_suite(
        eval_settings(
            "body deadline",
            task=lambda value: value,
            reporters=[reporter],
            trial_timeout_ms=fixture["options"]["trialTimeoutMs"],
        ),
        [("a", CaseMarks())],
    )

    async def body(ctx: Any) -> None:
        # A real blocking call is needed to starve the trial timer; no duration is asserted.
        time.sleep(fixture["testForm"]["blockMs"] / 1000)

    with pytest.raises(InfrastructureError) as caught:
        await suite.cases[0].run(body)
    assert fixture["testForm"]["reason"] in str(caught.value)
    await suite.close()
    case = next(event for event in reporter.events if event["type"] == "CaseCompleted")
    assert case["outcome"] == fixture["testForm"]["outcome"]
    assert case["reason"] == fixture["testForm"]["reason"]


def test_attachment_cycles_are_named_and_aliases_still_work() -> None:
    ctx = TrialContext("a", 1, nothing)
    cycle: list[Any] = []
    cycle.append(cycle)
    with pytest.raises(TypeError) as caught:
        ctx.attach("cycle", cycle)
    assert (
        str(caught.value)
        == 'ctx.attach: the value of "cycle" must be JSON: a value contains a cycle'
    )
    shared: list[int] = [1]
    ctx.attach("alias", [shared, shared])


def test_a_reason_first_line_splits_only_at_line_feed() -> None:
    first = "first\u2028part\u0085part\rpart"
    assert _first_line(first + "\nsecond") == first


def test_wilson_rounds_counts_to_doubles_before_validation() -> None:
    assert wilson(9007199254740993, 9007199254740992) == wilson(9007199254740992, 9007199254740992)
    with pytest.raises(ValueError, match="Infinity"):
        wilson(10**400, 10**400)


@asynctest
async def test_null_optional_score_fields_are_not_recorded() -> None:
    @scorer(name="optional", version="1")
    async def optional(case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
        return ScoreValue(1, passed=True, reason=None, data=None)

    reporter = MemoryReporter()
    check = SimpleNamespace(name="optional", evaluate=lambda _: ScoreValue(1, passed=True))
    await run_eval(
        single_case_eval(lambda _: "right", scorers=[optional], checks=[check]),
        reporters=[reporter],
    )
    trial = next(event for event in reporter.events if event["type"] == "TrialCompleted")
    checked = next(event for event in reporter.events if event["type"] == "CheckCompleted")
    assert "reason" not in trial["scores"][0]
    assert "data" not in trial["scores"][0]
    assert "reason" not in checked
    assert "data" not in checked


@asynctest
async def test_attach_records_a_copy_of_the_value() -> None:
    payload: dict[str, Any] = {"items": [1, {"deep": "old"}], "pair": (1, 2)}

    async def task(_: str, ctx: TrialContext) -> str:
        ctx.attach("payload", payload)
        payload["items"][1]["deep"] = "new"
        payload["items"].append(3)
        payload["added"] = True
        return "right"

    reporter = MemoryReporter()
    result = await run_eval(single_case_eval(task), reporters=[reporter])
    expected = {"items": [1, {"deep": "old"}], "pair": [1, 2]}
    event = next(
        event
        for event in reporter.events
        if event["type"] == "AttachmentAdded" and event["name"] == "payload"
    )
    assert event["value"] == expected
    recorded = [
        attachment
        for attachment in result.cases[0].trials[0].attachments
        if attachment.name == "payload"
    ]
    assert [attachment.value for attachment in recorded] == [
        {"items": [1, {"deep": "old"}], "pair": (1, 2)}
    ]


def test_attach_copy_keeps_types_order_and_the_deepest_value() -> None:
    seen: list[tuple[str, Any]] = []
    ctx = TrialContext("a", 1, lambda name, value: seen.append((name, value)))
    value = {"b": (1, [2]), "a": None}
    deepest = nested(499, "arrays")
    ctx.attach("value", value)
    ctx.attach("deepest", deepest)
    copy_of_value = seen[0][1]
    assert copy_of_value == value
    assert copy_of_value is not value
    assert copy_of_value["b"] is not value["b"]
    assert isinstance(copy_of_value["b"], tuple)
    assert list(copy_of_value) == ["b", "a"]
    assert seen[1][1] == deepest
    assert seen[1][1] is not deepest


@asynctest
async def test_definition_input_hash_is_taken_before_the_first_trial() -> None:
    original = {"question": "What is 2 + 2?", "tags": ["math"]}

    async def task(value: dict[str, Any], ctx: TrialContext) -> str:
        value["question"] = "changed"
        value["tags"].append("mutated")
        return "right"

    definition = EvalDefinition(
        name="mutating input",
        dataset=Dataset(
            id="mutating input",
            cases=[EvalCase(id="only", input=copy.deepcopy(original), expected="right")],
        ),
        task=task,
        scorers=[equals],
        trials=2,
    )
    reporter = MemoryReporter()
    result = await run_eval(definition, reporters=[reporter])
    completed = next(event for event in reporter.events if event["type"] == "CaseCompleted")
    assert completed["inputHash"] == input_hash(original)
    assert result.cases[0].input_hash == input_hash(original)
    assert completed["inputHash"] == input_hash(definition.dataset.cases[0].input)


@asynctest
async def test_run_attachment_is_a_copy_of_the_input_and_the_output() -> None:
    @scorer(name="mutates", version="1")
    def mutates(case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
        # A scorer runs after the call and changes both values that the call recorded.
        case.input["messages"].append("later")
        output["reply"].append("later")
        return ScoreValue(1, passed=True)

    def task(value: dict[str, Any]) -> dict[str, Any]:
        return {"reply": list(value["messages"])}

    definition = EvalDefinition(
        name="copies",
        dataset=Dataset(cases=[EvalCase(id="only", input={"messages": ["hi"]})]),
        task=task,
        scorers=[mutates],
    )
    reporter = MemoryReporter()
    result = await run_eval(definition, reporters=[reporter])
    recorded = {"input": {"messages": ["hi"]}, "output": {"reply": ["hi"]}}
    assert [(a.name, a.value) for a in result.cases[0].trials[0].attachments] == [("run", recorded)]
    event = next(event for event in reporter.events if event["type"] == "AttachmentAdded")
    assert event["value"] == recorded


@asynctest
async def test_a_task_that_makes_its_input_a_cycle_ends_the_trial_in_error() -> None:
    def task(value: dict[str, Any]) -> str:
        value["self"] = value
        return "right"

    definition = EvalDefinition(
        name="cyclic input",
        dataset=Dataset(cases=[EvalCase(id="only", input={}, expected="right")]),
        task=task,
        scorers=[equals],
    )
    result = await run_eval(definition)
    assert result.cases[0].outcome == "error"
    assert (
        result.cases[0].reason == "TypeError: run: the input must be JSON: a value contains a cycle"
    )


@pytest.mark.parametrize(
    "make", [lambda: ValueError("the task broke"), lambda: AssertionError("the task broke")]
)
@asynctest
async def test_a_task_that_makes_its_input_a_cycle_and_raises_keeps_its_error(
    make: Any,
) -> None:
    def task(value: dict[str, Any]) -> str:
        value["self"] = value
        raise make()

    definition = EvalDefinition(
        name="cyclic input then raise",
        dataset=Dataset(cases=[EvalCase(id="only", input={}, expected="right")]),
        task=task,
        scorers=[equals],
    )
    result = await run_eval(definition)
    trial = result.cases[0].trials[0]
    assert result.cases[0].outcome == "fail"
    assert trial.error is not None
    assert trial.error.message == "the task broke"
    # The call still records its input, as the reason that JSON cannot hold it.
    assert [(a.name, a.value) for a in trial.attachments] == [
        ("run", {"input": "not JSON: a value contains a cycle"})
    ]


class _Unreadable(dict):  # type: ignore[type-arg]
    def __getitem__(self, key: Any) -> Any:
        raise RuntimeError("secret message")


@pytest.mark.parametrize("throws", [True, False])
@asynctest
async def test_an_input_that_raises_when_core_reads_it_has_a_fixed_reason(*, throws: bool) -> None:
    def task(value: dict[str, Any]) -> str:
        value["unreadable"] = _Unreadable(a=1)
        if throws:
            raise ValueError("the task broke")
        return "right"

    definition = EvalDefinition(
        name="unreadable input",
        dataset=Dataset(cases=[EvalCase(id="only", input={}, expected="right")]),
        task=task,
        scorers=[equals],
    )
    result = await run_eval(definition)
    trial = result.cases[0].trials[0]
    if throws:
        assert result.cases[0].outcome == "fail"
        assert [(a.name, a.value) for a in trial.attachments] == [
            ("run", {"input": "not JSON: the value could not be read"})
        ]
    else:
        assert result.cases[0].outcome == "error"
        assert result.cases[0].reason == (
            "TypeError: run: the input must be JSON: the value could not be read"
        )
        assert trial.attachments == ()


class _Cancelling(dict):  # type: ignore[type-arg]
    def __getitem__(self, key: Any) -> Any:
        # A cancellation that nobody requested is a bad value, not a cancelled task.
        raise asyncio.CancelledError("secret message")


@pytest.mark.parametrize("unreadable", [_Unreadable, _Cancelling])
@asynctest
async def test_an_output_that_raises_when_core_reads_it_is_misuse_not_a_failed_answer(
    unreadable: type[dict[str, Any]],
) -> None:
    scored = 0

    @scorer(name="reads-ok", version="1")
    def reads_ok(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        nonlocal scored
        scored += 1
        return ScoreValue(1.0, passed=True)

    result = await run_eval(
        EvalDefinition(
            name="unreadable output",
            dataset=Dataset(cases=[EvalCase(id="only", input="x")]),
            task=lambda value: unreadable(ok=True),
            scorers=[reads_ok],
        )
    )

    trial = result.cases[0].trials[0]
    assert result.cases[0].outcome == "error"
    assert trial.error_class == "misuse"
    assert trial.error is not None
    assert trial.error.message == "run: the output could not be read"
    # The error of the user, and its stack, stay out of the recorded event.
    assert trial.error.cause is None
    assert trial.attachments == ()
    assert scored == 0


@asynctest
async def test_an_input_that_raises_cancellation_when_core_reads_it_is_misuse() -> None:
    def task(value: dict[str, Any]) -> str:
        value["unreadable"] = _Cancelling(a=1)
        return "right"

    result = await run_eval(
        EvalDefinition(
            name="cancelling input",
            dataset=Dataset(cases=[EvalCase(id="only", input={}, expected="right")]),
            task=task,
            scorers=[equals],
        )
    )
    trial = result.cases[0].trials[0]
    assert trial.error_class == "misuse"
    assert trial.error is not None
    assert trial.error.message == "run: the input must be JSON: the value could not be read"


@asynctest
async def test_run_case_refuses_an_input_that_became_a_cycle_before_any_trial() -> None:
    runs = 0
    input_value: dict[str, Any] = {}

    def task(value: dict[str, Any]) -> str:
        nonlocal runs
        runs += 1
        return "right"

    case = EvalCase(id="only", input=input_value, expected="right")
    definition = EvalDefinition(
        name="mutated input",
        dataset=Dataset(cases=[case]),
        task=task,
        scorers=[equals],
    )
    reporter = MemoryReporter()
    run = await start_run(definition, reporters=[reporter])
    input_value["self"] = input_value
    try:
        with pytest.raises(TypeError, match="cycle"):
            await run.run_case(case)
        assert runs == 0
        assert "CaseStarted" not in reporter.types()
    finally:
        await run.finish()
