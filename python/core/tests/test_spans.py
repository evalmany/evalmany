"""Tests of recorded agent spans, their event shape and their projections."""

from __future__ import annotations

import asyncio
import copy
import json
import threading
import time
from pathlib import Path
from typing import Any, cast

import pytest

from python.core.tests.support import (
    MemoryReporter,
    assert_valid_event,
    asynctest,
    nested,
    read_spec,
    revive,
    single_case_eval,
)
from trialkit.core import (
    ScoreValue,
    Span,
    TrialContext,
    jsonl_file,
    model_calls_of,
    read_runs,
    run_eval,
    scorer,
    tool_calls_of,
)
from trialkit.core._errors import is_misuse
from trialkit.core._jsontext import json_text
from trialkit.core._spans import validate_spans
from trialkit.core.adapter import (
    CaseMarks,
    EvalTestContext,
    create_eval_suite,
    eval_settings,
)

_VALID = cast("list[dict[str, Any]]", read_spec("fixtures/spans/valid.json"))
_INVALID = cast("list[dict[str, Any]]", read_spec("fixtures/spans/invalid.json"))
_PROJECTIONS = cast("dict[str, list[dict[str, Any]]]", read_spec("fixtures/spans/projections.json"))


def _span(span_id: str, *, attributes: dict[str, Any] | None = None) -> Span:
    return cast(
        Span,
        {
            "name": "chat",
            "spanId": span_id,
            "attributes": {} if attributes is None else attributes,
            "status": "ok",
        },
    )


def _valid() -> list[dict[str, Any]]:
    return cast("list[dict[str, Any]]", revive(copy.deepcopy(_VALID)))


def _discard_attachment(_: str, __: Any) -> None:
    return None


def _levels(value: Any) -> int:
    deepest = 0
    todo: list[tuple[Any, int]] = [(value, 1)]
    while todo:
        item, level = todo.pop()
        if isinstance(item, list | dict):
            deepest = max(deepest, level)
            children = item.values() if isinstance(item, dict) else item
            todo.extend((child, level + 1) for child in children)
    return deepest


def test_valid_fixture_projects_tool_and_model_calls() -> None:
    spans = validate_spans(_valid())

    assert json.loads(json_text(spans)) == _VALID
    assert tool_calls_of(spans) == _PROJECTIONS["toolCalls"]
    assert model_calls_of(spans) == _PROJECTIONS["modelCalls"]


def test_optional_nulls_are_omitted_and_integral_float_times_use_json_number_text() -> None:
    source = cast(
        Span,
        {
            "name": "chat",
            "spanId": "one",
            "parentSpanId": None,
            "start": 1.0,
            "end": 1.0,
            "attributes": {},
            "status": "ok",
        },
    )
    ctx = TrialContext("only", 1, _discard_attachment)
    ctx.span(source)

    (recorded,) = ctx.spans
    assert "parentSpanId" not in recorded
    assert recorded["start"] == 1.0
    assert recorded["end"] == 1.0
    assert '"start":1' in json_text(recorded)


@pytest.mark.parametrize("start", [5.0, 5.5])
def test_times_accept_integral_and_fractional_floats(start: float) -> None:
    source = _span("timed")
    source["start"] = start
    ctx = TrialContext("only", 1, _discard_attachment)
    ctx.span(source)
    assert ctx.spans[0]["start"] == start


@pytest.mark.parametrize("kind", ["deep", "cycle"])
def test_deep_or_circular_attributes_raise_misuse_without_appending(kind: str) -> None:
    cycle: dict[str, Any] = {}
    cycle["self"] = cycle
    value = nested(10_000, "objects") if kind == "deep" else cycle
    source = _span("__proto__", attributes={"constructor": value})
    ctx = TrialContext("only", 1, _discard_attachment)
    for validate in (lambda: ctx.span(source), lambda: validate_spans([source])):
        with pytest.raises(TypeError) as raised:
            validate()
        assert is_misuse(raised.value)
        assert "ctx.span:" in str(raised.value)
        assert ctx.spans == ()


def test_marker_like_attribute_key_stays_quoted_in_the_error() -> None:
    source = _span("marker", attributes={"\0NaN": float("nan")})
    with pytest.raises(TypeError) as raised:
        validate_spans([source])
    assert str(raised.value) == 'ctx.span: attributes["\\u0000NaN"] must be a JSON value, got NaN'


def test_span_keeps_explicit_surrogate_pairs_in_attribute_keys() -> None:
    key = "\ud83d\ude00"
    ctx = TrialContext("only", 1, _discard_attachment)
    ctx.span(_span("one", attributes={"nested": {key: 1}}))

    (recorded,) = ctx.spans
    assert recorded["attributes"] == {"nested": {key: 1}}


def test_projections_keep_absent_or_malformed_semantic_attributes_as_null() -> None:
    spans = validate_spans(
        [
            _span(
                "tool",
                attributes={
                    "gen_ai.operation.name": "execute_tool",
                    "gen_ai.tool.name": 1,
                },
            ),
            _span(
                "model",
                attributes={
                    "gen_ai.operation.name": "generate_content",
                    "gen_ai.request.model": [],
                },
            ),
        ]
    )

    assert tool_calls_of(spans) == [
        {
            "name": None,
            "arguments": None,
            "hasArguments": False,
            "result": None,
            "hasResult": False,
            "spanId": "tool",
            "index": 0,
        }
    ]
    assert model_calls_of(spans) == [{"name": "chat", "model": None, "spanId": "model", "index": 1}]


def test_tool_calls_tell_an_absent_attribute_from_a_null_one() -> None:
    tool = {"gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup"}
    spans = validate_spans(
        [
            _span("absent", attributes=tool),
            _span(
                "null",
                attributes={
                    **tool,
                    "gen_ai.tool.call.arguments": None,
                    "gen_ai.tool.call.result": None,
                },
            ),
            _span("falsy-result", attributes={**tool, "gen_ai.tool.call.result": 0}),
            _span("empty-arguments", attributes={**tool, "gen_ai.tool.call.arguments": {}}),
        ]
    )

    assert [
        (call["arguments"], call["hasArguments"], call["result"], call["hasResult"])
        for call in tool_calls_of(spans)
    ] == [
        (None, False, None, False),
        (None, True, None, True),
        (None, False, 0, True),
        ({}, True, None, False),
    ]


@pytest.mark.parametrize(
    "row",
    _INVALID,
    ids=[f"{index}: {row['problem']}" for index, row in enumerate(_INVALID)],
)
def test_each_invalid_fixture_row_fails_the_first_bad_append(row: dict[str, Any]) -> None:
    ctx = TrialContext("only", 1, _discard_attachment)
    spans = cast("list[dict[str, Any]]", revive(copy.deepcopy(row["value"])))

    for index, span in enumerate(spans):
        error: TypeError | None = None
        try:
            ctx.span(cast(Span, span))
        except TypeError as caught:
            error = caught
        if error is None:
            continue
        assert is_misuse(error)
        assert str(error) == row["problem"]
        assert len(ctx.spans) == index
        break
    else:
        pytest.fail("the invalid fixture did not fail")


@pytest.mark.parametrize(
    "row",
    _INVALID,
    ids=[f"{index}: {row['problem']}" for index, row in enumerate(_INVALID)],
)
def test_a_label_starts_the_message_of_each_invalid_fixture_row(row: dict[str, Any]) -> None:
    spans = revive(copy.deepcopy(row["value"]))

    with pytest.raises(TypeError) as raised:
        validate_spans(spans, "spans_of")

    assert is_misuse(raised.value)
    assert str(raised.value) == "spans_of: " + row["problem"].removeprefix("ctx.span: ")


def test_a_label_starts_the_message_for_a_value_that_is_not_a_list_too() -> None:
    with pytest.raises(TypeError) as raised:
        validate_spans("spans", "spans_of")

    assert is_misuse(raised.value)
    assert str(raised.value) == 'spans_of: spans must be an array, got "spans"'


def test_without_a_label_the_message_starts_with_ctx_span() -> None:
    with pytest.raises(TypeError) as raised:
        validate_spans("spans")

    assert str(raised.value) == 'ctx.span: spans must be an array, got "spans"'


def test_schema_and_whole_list_validation_apply_to_recorded_spans() -> None:
    event: dict[str, Any] = {
        "schemaVersion": 1,
        "runId": "run-1",
        "time": "2026-11-03T10:11:12.345Z",
        "type": "TrialCompleted",
        "caseId": "only",
        "trial": 1,
        "outcome": "pass",
        "scores": [],
        "durationMs": 1,
        "spans": _valid(),
    }

    assert_valid_event(event)
    assert json.loads(json_text(validate_spans(event["spans"]))) == _VALID

    semantic_problem = {**event, "spans": [_span("child", attributes={"x": 1})]}
    semantic_problem["spans"][0]["parentSpanId"] = "missing"
    assert_valid_event(semantic_problem)
    with pytest.raises(TypeError) as raised:
        validate_spans(semantic_problem["spans"])
    assert str(raised.value) == 'ctx.span: parentSpanId must name an earlier span, got "missing"'


def test_count_and_byte_boundaries_accept_the_largest_valid_span_list() -> None:
    count_boundary = [_span(f"s-{index}") for index in range(1_000)]
    assert len(validate_spans(count_boundary)) == 1_000

    oversized_row = next(row for row in _INVALID if "UTF-8 bytes" in row["problem"])
    oversized = cast("list[dict[str, Any]]", revive(copy.deepcopy(oversized_row["value"])))
    text = oversized[0]["attributes"]["text"]
    assert isinstance(text, str)
    accepted = copy.deepcopy(oversized)
    accepted[0]["attributes"]["text"] = text[:-1]
    spans = validate_spans(accepted)
    assert len(json_text(spans).encode("utf-8")) == 1_048_576


def test_depth_boundary_counts_the_complete_trial_completed_line(tmp_path: Path) -> None:
    deep = _span("deep", attributes={"nested": nested(496, "arrays")})
    accepted = validate_spans([deep])
    assert len(accepted) == 1

    ctx = TrialContext("only", 1, _discard_attachment)
    with pytest.raises(TypeError) as raised:
        ctx.span(_span("too-deep", attributes={"nested": nested(497, "arrays")}))
    assert str(raised.value) == "ctx.span: attributes exceed 500 JSON levels, got 501"

    async def task(_: str, trial: TrialContext) -> str:
        trial.span(deep)
        return "right"

    result = asyncio.run(run_eval(single_case_eval(task), reporters=[jsonl_file(dir=tmp_path)]))
    assert result.reporter_errors == ()
    (file,) = tmp_path.iterdir()
    lines = [json.loads(text) for text in file.read_text("utf-8").splitlines()]
    line = next(event for event in lines if event["type"] == "TrialCompleted")
    assert _levels(line) == 500
    (found,) = read_runs([file])
    assert found.problems == []


def test_span_snapshots_are_isolated_from_inputs_and_readers() -> None:
    source_attributes: dict[str, Any] = {"nested": {"value": 1}, "items": ["a"]}
    source = _span("one", attributes=source_attributes)
    ctx = TrialContext("only", 1, _discard_attachment)
    ctx.span(source)

    source["name"] = "changed"
    source_attributes["nested"]["value"] = 2
    source_attributes["items"].append("b")
    recorded = ctx.spans[0]
    attributes = cast("dict[str, Any]", recorded["attributes"])
    assert recorded["name"] == "chat"
    assert attributes == {"items": ["a"], "nested": {"value": 1}}
    recorded["name"] = "changed"
    attributes["nested"]["value"] = 2
    attributes["items"].append("b")
    assert ctx.spans[0]["name"] == "chat"
    assert ctx.spans[0]["attributes"] == {"items": ["a"], "nested": {"value": 1}}


@asynctest
async def test_trial_completed_omits_empty_spans_and_scorers_read_recorded_spans() -> None:
    reporter = MemoryReporter()

    async def task(_: str, trial: TrialContext) -> str:
        return "right"

    result = await run_eval(single_case_eval(task), reporters=[reporter])
    assert result.cases[0].trials[0].spans == ()
    completed = next(event for event in reporter.events if event["type"] == "TrialCompleted")
    assert "spans" not in completed

    seen: list[tuple[Span, ...]] = []

    @scorer(name="sees spans", version="1")
    def sees_spans(_: object, __: object, trial: TrialContext) -> ScoreValue:
        seen.append(trial.spans)
        return ScoreValue(1.0, passed=True)

    async def task_with_span(_: str, trial: TrialContext) -> str:
        trial.span(_span("scorer"))
        return "right"

    result = await run_eval(single_case_eval(task_with_span, scorers=[sees_spans]))
    assert result.cases[0].trials[0].spans[0]["spanId"] == "scorer"
    assert seen[0][0]["spanId"] == "scorer"


@asynctest
async def test_spans_are_recorded_on_an_error_and_round_trip_the_writer(tmp_path: Path) -> None:
    reporter = MemoryReporter()

    async def task(_: str, trial: TrialContext) -> str:
        trial.span(_span("before-error"))
        raise ValueError("bad output")

    result = await run_eval(single_case_eval(task), reporters=[reporter, jsonl_file(dir=tmp_path)])
    trial = result.cases[0].trials[0]
    assert trial.outcome == "fail"
    assert trial.spans[0]["spanId"] == "before-error"
    completed = next(event for event in reporter.events if event["type"] == "TrialCompleted")
    assert_valid_event(completed)
    assert validate_spans(completed["spans"])[0]["spanId"] == "before-error"

    (file,) = tmp_path.iterdir()
    (found,) = read_runs([file])
    reloaded = next(event for event in found.runs[0].events if event["type"] == "TrialCompleted")
    assert reloaded.get("spans") == completed["spans"]


@asynctest
async def test_a_late_span_after_timeout_is_a_no_op() -> None:
    late = asyncio.Event()
    calls = 0
    errors: list[BaseException] = []

    async def task(_: str, trial: TrialContext) -> str:
        nonlocal calls
        trial.span(_span("before-timeout"))
        try:
            await asyncio.Event().wait()
        finally:
            try:
                trial.span(cast(Span, {"events": []}))
            except BaseException as error:
                errors.append(error)
            calls += 1
            late.set()
        return "right"

    # This test checks the real trial timer. The cancellation reaches the task after ctx._end().
    result = await run_eval(single_case_eval(task), trial_timeout_ms=20)
    await late.wait()

    assert calls == 1
    assert errors == []
    trial = result.cases[0].trials[0]
    assert trial.outcome == "error"
    assert [span["spanId"] for span in trial.spans] == ["before-timeout"]


@asynctest
async def test_a_plain_task_records_spans_while_the_loop_reads_them() -> None:
    recorded = threading.Event()
    release = threading.Event()
    contexts: list[TrialContext] = []

    def task(_: str, trial: TrialContext) -> str:
        trial.span(_span("worker-first"))
        contexts.append(trial)
        recorded.set()
        release.wait()
        trial.span(_span("worker-second"))
        return "right"

    running = asyncio.create_task(run_eval(single_case_eval(task)))
    try:
        await asyncio.to_thread(recorded.wait)
        assert [span["spanId"] for span in contexts[0].spans] == ["worker-first"]
    finally:
        release.set()
    result = await running
    assert [span["spanId"] for span in result.cases[0].trials[0].spans] == [
        "worker-first",
        "worker-second",
    ]


@asynctest
async def test_the_test_form_forwards_span_and_spans() -> None:
    reporter = MemoryReporter()

    async def task(text: str, trial: TrialContext) -> str:
        trial.span(_span("task"))
        return text

    suite = create_eval_suite(
        eval_settings("spans", task=task), [("only", CaseMarks())], reporters=[reporter]
    )

    async def body(test: EvalTestContext) -> None:
        test.span(_span("body"))
        assert [span["spanId"] for span in test.spans] == ["body"]
        assert await test.run("right") == "right"
        assert [span["spanId"] for span in test.spans] == ["body", "task"]

    assert (await suite.cases[0].run(body)).status == "pass"
    await suite.close()
    completed = next(event for event in reporter.events if event["type"] == "TrialCompleted")
    assert [span["spanId"] for span in completed["spans"]] == ["body", "task"]


def test_appending_longer_span_chains_does_linear_id_work() -> None:
    def measure(size: int) -> tuple[int, int]:
        operations = 0
        best_ns = 2**63 - 1

        class ProbeId(str):
            def __eq__(self, other: object) -> bool:
                nonlocal operations
                operations += 1
                return str.__eq__(self, other)

            def __hash__(self) -> int:
                nonlocal operations
                operations += 1
                return str.__hash__(self)

        for _ in range(3):
            ctx = TrialContext("only", 1, _discard_attachment)
            operations = 0
            started = time.perf_counter_ns()
            for index in range(size):
                source = _span(ProbeId(f"append-probe-{index}"))
                if index:
                    source["parentSpanId"] = ProbeId(f"append-probe-{index - 1}")
                ctx.span(source)
            best_ns = min(best_ns, time.perf_counter_ns() - started)
            assert len(ctx.spans) == size
        return operations, best_ns

    small = measure(64)
    large = measure(256)
    print(f"span append work/timing: {small=} {large=}")
    assert small[0] >= 63
    assert large[0] <= small[0] * 8


def test_rejected_span_does_not_reserve_its_id_or_parent() -> None:
    ctx = TrialContext("only", 1, _discard_attachment)
    source = _span("retry")
    source["start"] = 2
    source["end"] = 1
    with pytest.raises(TypeError, match="end must be >= start"):
        ctx.span(source)
    child = _span("child")
    child["parentSpanId"] = "retry"
    with pytest.raises(TypeError, match="parentSpanId must name an earlier span"):
        ctx.span(child)
    ctx.span(_span("retry"))
    ctx.span(child)
    assert [item["spanId"] for item in ctx.spans] == ["retry", "child"]
