"""Trial-local log capture and its language-neutral payload."""

from __future__ import annotations

import asyncio
import sys
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from typing import Any, cast

import pytest

from python.core.tests.support import SPEC, MemoryReporter, asynctest, read_spec, single_case_eval
from trialkit.core import TrialContext, console_reporter, read_runs, run_eval
from trialkit.core._errors import is_misuse
from trialkit.core._jsontext import json_text
from trialkit.core._logs import LOG_ATTACHMENT, create_log, is_log_entry
from trialkit.core.adapter import CaseMarks, EvalTestContext, create_eval_suite, eval_settings
from trialkit.core.internal import validate_spans


def test_shared_fixture() -> None:
    fixture = cast("dict[str, Any]", read_spec("fixtures/trace-view.json"))
    assert all(is_log_entry(entry) for entry in fixture["logs"])
    assert not any(is_log_entry(entry) for entry in fixture["invalidLogs"])
    assert create_log("before <lookup>", {"count": 3}, 1, 0.5, 0)[0] == fixture["logs"][0]
    assert len(validate_spans(fixture["spans"])) == 3


def test_stateful_data_is_serialized_once_and_errors_are_misuse() -> None:
    class Changing(dict[str, Any]):
        calls = 0

        def items(self) -> Any:
            self.calls += 1
            return [("count", self.calls)]

    data = Changing(count=0)
    entry, _ = create_log("once", data, 1, 0, 0)
    assert entry["data"] == {"count": 1}
    assert data.calls == 1

    class Broken(dict[str, Any]):
        def items(self) -> Any:
            raise ValueError("broken")

    for value in (Broken(a=1), {"nested": float("nan")}, {"nested": object()}, {1: "bad"}):
        with pytest.raises(TypeError) as raised:
            create_log("bad", value, 1, 0, 0)
        assert is_misuse(raised.value)
        assert "ctx.log" in str(raised.value)


def test_snapshot_uses_the_serialized_number_and_no_recursive_walk() -> None:
    class ChangingFloat(float):
        calls = 0

        def __float__(self) -> float:
            self.calls += 1
            return float(self.calls)

    number = ChangingFloat(0)
    entry, _ = create_log("number", number, 1, 0, 0)
    assert entry["data"] == 1
    assert json_text(entry).endswith('"data":1}')
    assert number.calls == 1

    value: Any = "end"
    for _ in range(150):
        value = [value]
    previous = sys.getrecursionlimit()
    try:
        sys.setrecursionlimit(100)
        entry, _ = create_log("deep", value, 1, 0, 0)
    finally:
        sys.setrecursionlimit(previous)
    value = entry["data"]
    for _ in range(150):
        (value,) = value
    assert value == "end"


@asynctest
async def test_live_serialization_failure_is_misuse_and_does_not_consume_sequence() -> None:
    sent: list[tuple[str, Any]] = []
    ctx = TrialContext("c", 1, lambda name, value: sent.append((name, value)))
    with pytest.raises(TypeError) as raised:
        ctx.log("bad", data={"nested": object()})
    assert is_misuse(raised.value)
    ctx.log("good")
    assert sent[0][1]["sequence"] == 1
    assert sent[0][1]["message"] == "good"

    def bad_task(_: str, trial: TrialContext) -> str:
        trial.log("bad", data={"nested": float("nan")})
        return "right"

    result = await run_eval(single_case_eval(bad_task))
    assert result.cases[0].outcome == "error"


def test_reads_mixed_language_trace_history() -> None:
    (found,) = read_runs([SPEC / "fixtures" / "trace-mixed.jsonl"], attachments=[LOG_ATTACHMENT])
    assert found.problems == []
    messages: list[tuple[str, str]] = []
    for run in found.runs:
        value = run.attachments[0].get("value")
        assert isinstance(value, dict)
        message: object = value.get("message")
        assert isinstance(message, str)
        messages.append((run.run_id, message))
    assert messages == [
        ("ts-trace", "TypeScript ☃"),
        ("py-trace", "Python ☃"),
    ]


def test_offsets_snapshot_and_late_calls(monkeypatch: pytest.MonkeyPatch) -> None:
    sent: list[tuple[str, Any]] = []
    monkeypatch.setattr(
        "trialkit.core._context.time", SimpleNamespace(perf_counter=lambda: 10.0125)
    )
    ctx = TrialContext("c", 1, lambda name, value: sent.append((name, value)), _origin=10.0)
    data = {"list": ["original"]}
    ctx.log("first", data=data)
    data["list"][0] = "changed"
    ctx.log("second", data=None)
    ctx._end()
    ctx.log(cast("str", 3), data=object())
    assert [name for name, _ in sent] == [LOG_ATTACHMENT, LOG_ATTACHMENT]
    assert sent[0][1]["sequence"] == 1
    assert sent[0][1]["offsetMs"] == pytest.approx(12.5)
    assert sent[0][1]["data"] == {"list": ["original"]}
    assert sent[1][1]["sequence"] == 2
    assert "data" not in sent[1][1]


def test_concurrent_logs_are_snapshotted_and_emitted_in_sequence() -> None:
    sent: list[tuple[str, Any]] = []
    ctx = TrialContext("c", 1, lambda name, value: sent.append((name, value)))
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(lambda n: ctx.log(str(n), data={"n": n}), range(100)))
    assert [value["sequence"] for _, value in sent] == list(range(1, 101))
    assert {value["data"]["n"] for _, value in sent} == set(range(100))


def test_limits_depth_unicode_and_invalid_values() -> None:
    for message, data in [(1, None), ("bad", float("nan")), ("bad", {1, 2})]:
        with pytest.raises(TypeError) as raised:
            create_log(message, data, 1, 0, 0)
        assert is_misuse(raised.value)
    deep: Any = "x"
    for _ in range(498):
        deep = [deep]
    assert create_log("deep", deep, 1, 0, 0)[0]["sequence"] == 1
    with pytest.raises(TypeError, match="nested"):
        create_log("deep", [deep], 1, 0, 0)
    base = len(json_text({"sequence": 1, "offsetMs": 0, "message": ""}).encode())
    assert create_log("a" * (8192 - base), None, 1, 0, 0)[1] == 8192
    with pytest.raises(TypeError, match="8192"):
        create_log("a" * (8193 - base), None, 1, 0, 0)
    with pytest.raises(TypeError, match="8192"):
        create_log("☃" * 3000, None, 1, 0, 0)
    surrogate, size = create_log("\ud800", {"\udfff": "\ud800"}, 1, 0, 0)
    assert "\\ud800" in json_text(surrogate)
    assert size == len(json_text(surrogate).encode("utf-8"))
    with pytest.raises(TypeError, match="1000"):
        create_log("a", None, 1001, 0, 0)
    with pytest.raises(TypeError, match="262144"):
        create_log("a", None, 1, 0, 262144)


def test_live_context_enforces_count_without_consuming_rejected_entries() -> None:
    sent: list[tuple[str, Any]] = []
    ctx = TrialContext("c", 1, lambda name, value: sent.append((name, value)))
    with pytest.raises(TypeError, match="message"):
        ctx.log(cast("str", 7))
    for _ in range(1000):
        ctx.log("entry")
    with pytest.raises(TypeError, match="1000"):
        ctx.log("excess")
    assert [value["sequence"] for _, value in sent] == list(range(1, 1001))


def test_live_context_enforces_total_bytes_without_a_sequence_gap() -> None:
    sent: list[tuple[str, Any]] = []
    ctx = TrialContext("c", 1, lambda name, value: sent.append((name, value)))
    rejected: TypeError | None = None
    for _ in range(40):
        try:
            ctx.log("x" * 8000)
        except TypeError as error:
            rejected = error
            break
    assert rejected is not None
    assert is_misuse(rejected)
    assert "262144" in str(rejected)
    ctx.log("small")
    assert sent[-1][1]["message"] == "small"
    assert sent[-1][1]["sequence"] == len(sent)


@asynctest
async def test_test_form_logs_share_the_trial_sequence() -> None:
    reporter = MemoryReporter()

    async def task(text: str, ctx: TrialContext) -> str:
        ctx.log("task")
        return text

    suite = create_eval_suite(
        eval_settings("logs", task=task), [("only", CaseMarks())], reporters=[reporter]
    )

    async def body(ctx: EvalTestContext) -> None:
        ctx.log("body", data={"n": 1})
        assert await ctx.run("right") == "right"

    assert (await suite.cases[0].run(body)).status == "pass"
    await suite.close()
    logs = [event["value"] for event in reporter.events if event.get("name") == LOG_ATTACHMENT]
    assert [(entry["sequence"], entry["message"]) for entry in logs] == [(1, "body"), (2, "task")]


@asynctest
async def test_skip_and_timeout_keep_logs_and_ignore_late_calls() -> None:
    skipped = MemoryReporter()

    def skip(_: str, ctx: TrialContext) -> str:
        ctx.log("before skip")
        ctx.skip("not ready")

    await run_eval(single_case_eval(skip), reporters=[skipped])
    assert "TrialCompleted" not in skipped.types()
    assert any(event.get("name") == LOG_ATTACHMENT for event in skipped.events)

    timed = MemoryReporter()
    late = asyncio.Event()
    errors: list[BaseException] = []

    async def wait(_: str, ctx: TrialContext) -> str:
        ctx.log("before timeout")
        try:
            await asyncio.Event().wait()
        finally:
            try:
                ctx.log(cast("str", 7), data=object())
            except BaseException as error:
                errors.append(error)
            late.set()
        return "right"

    # This test exercises the real trial timer; the task waits on an event, not a sleep.
    result = await run_eval(single_case_eval(wait), reporters=[timed], trial_timeout_ms=20)
    await late.wait()
    assert result.cases[0].outcome == "error"
    assert errors == []
    messages = [
        event["value"]["message"] for event in timed.events if event.get("name") == LOG_ATTACHMENT
    ]
    assert messages == ["before timeout"]


@asynctest
async def test_console_logs_are_verbose_only() -> None:
    quiet: list[str] = []
    verbose: list[str] = []

    def task(value: str, ctx: TrialContext) -> str:
        ctx.log("console evidence")
        return value

    await run_eval(
        single_case_eval(task),
        reporters=[
            console_reporter(write=quiet.append),
            console_reporter(write=verbose.append, verbose=True),
        ],
    )
    assert "console evidence" not in "".join(quiet)
    assert "console evidence" in "".join(verbose)
