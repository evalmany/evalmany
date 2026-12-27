"""Cumulative usage must remain finite and atomic at every recording boundary."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from evalmany.core import (
    AtLeast,
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    jsonl_file,
    read_runs,
    run_eval,
    scorer,
)
from evalmany.core import _context as context_module
from evalmany.core import _run as run_module
from evalmany.core import _trial as trial_module
from evalmany.core._events import EventBus
from python.core.tests.support import SPEC, asynctest

FIXTURE = json.loads((SPEC / "fixtures/usage-overflow.json").read_text("utf-8"))
FIELDS = {
    "inputTokens": "input_tokens",
    "outputTokens": "output_tokens",
    "cachedInputTokens": "cached_input_tokens",
    "reasoningTokens": "reasoning_tokens",
    "cost": "cost",
}


@pytest.mark.parametrize("field", FIXTURE["fields"])
@pytest.mark.parametrize("mode", FIXTURE["modes"])
@asynctest
async def test_usage_overflow(field: str, mode: str, tmp_path: Path) -> None:
    usage: dict[str, Any] = {
        "input_tokens": 1,
        "output_tokens": 0,
        FIELDS[field]: FIXTURE["amount"],
    }
    path = tmp_path / "run.jsonl"

    async def task(_: str, ctx: TrialContext) -> str:
        ctx.add_usage(**usage)
        if mode == "calls":
            ctx.add_usage(**usage)
        return "ok"

    @scorer(name="pass", version="1")
    def passing(_: Any, __: Any, ctx: TrialContext) -> ScoreValue:
        if mode == "attribution":
            ctx.add_usage(**usage)
        return ScoreValue(1, passed=True)

    result = await run_eval(
        EvalDefinition(
            "overflow",
            Dataset(cases=[EvalCase(id="a", input="a")]),
            task,
            [passing],
            trials=2 if mode == "trials" else 1,
            early_stop=False,
        ),
        reporters=[jsonl_file(path=path)],
    )
    assert not result.summary.ok
    assert result.reporter_errors == ()
    assert getattr(result.summary.usage, FIELDS[field]) == FIXTURE["amount"]
    if field != "inputTokens":
        assert result.summary.usage.input_tokens == 1
    last = result.cases[0].trials[-1]
    assert last.outcome == "error"
    assert last.error_class == "misuse"
    files = list(read_runs([path]))
    assert files[0].problems == []
    assert files[0].runs[0].complete


@asynctest
async def test_input_plus_output_total_is_checked() -> None:
    async def task(_: str, ctx: TrialContext) -> str:
        ctx.add_usage(input_tokens=FIXTURE["amount"])
        ctx.add_usage(output_tokens=FIXTURE["amount"])
        return "ok"

    @scorer(name="pass", version="1")
    def passing(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    result = await run_eval(
        EvalDefinition(
            "total",
            Dataset(cases=[EvalCase(id="a", input="a")]),
            task,
            [passing],
        )
    )
    assert not result.summary.ok
    assert result.summary.usage.input_tokens == FIXTURE["amount"]
    assert result.summary.usage.output_tokens == 0
    assert result.cases[0].trials[0].error_class == "misuse"


@pytest.mark.parametrize("row", FIXTURE["runStop"], ids=lambda row: row["name"])
@asynctest
async def test_usage_overflow_stops_only_remaining_work(
    row: dict[str, Any], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[str] = []
    path = tmp_path / "stop.jsonl"
    clock_row = row.get("clock")
    now = 0.0 if clock_row is None else float(clock_row["startedMs"])
    if clock_row is not None:
        clock = SimpleNamespace(perf_counter=lambda: now / 1000)
        for module in (run_module, trial_module, context_module):
            monkeypatch.setattr(module, "time", clock)
        original_emit = EventBus.emit

        def emit(self: Any, event: Any, **kwargs: Any) -> None:
            nonlocal now
            if event["type"] == "TrialCompleted" and event["caseId"] == row["skipCase"]:
                now = float(clock_row["startedMs"])
            original_emit(self, event, **kwargs)

        monkeypatch.setattr(EventBus, "emit", emit)

    async def task(input: str, ctx: TrialContext) -> str:
        nonlocal now
        calls.append(input)
        ctx.add_usage(input_tokens=1, cost=0 if input == "c" else FIXTURE["amount"])
        if input == row.get("skipCase"):
            if clock_row is not None:
                now = float(clock_row["skippedMs"])
            diagnostics = row.get("diagnostics")
            if diagnostics is not None:
                for attachment in diagnostics["attachments"]:
                    ctx.attach(attachment["name"], attachment["value"])
                ctx.log(diagnostics["log"]["message"], data=diagnostics["log"]["data"])
                for name, value in diagnostics["metrics"].items():
                    ctx.metric(name, value)
                ctx.trace_id = diagnostics["traceId"]
                for span in diagnostics["spans"]:
                    ctx.span(span)
            ctx.skip("after usage")
        return "ok"

    @scorer(name="pass", version="1")
    def passing(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    result = await run_eval(
        EvalDefinition(
            "refused",
            Dataset(cases=[EvalCase(id=id, input=id) for id in row["caseIds"]]),
            task,
            [passing],
            trials=row["trials"],
            error_retries=row.get("errorRetries", 0),
            early_stop=False,
            verdict=AtLeast(1),
        ),
        reporters=[jsonl_file(path=path)],
    )
    assert calls == row["taskCalls"]
    assert [case.outcome for case in result.cases] == row["outcomes"]
    assert result.summary.stopped_by == row.get("stoppedBy")
    assert not result.summary.ok
    assert result.summary.usage.cost == FIXTURE["amount"]
    assert result.reporter_errors == ()
    refused = next(case for case in result.cases if case.outcome == "error").trials[-1]
    assert refused.outcome == "error"
    assert refused.error_class == "misuse"
    assert refused.usage is None
    events = [json.loads(line) for line in path.read_text("utf-8").split("\n") if line]
    assert [event["caseId"] for event in events if event["type"] == "CaseCompleted"] == row[
        "caseIds"
    ]
    diagnostics = row.get("diagnostics")
    if diagnostics is not None:
        assert [
            {"name": attachment.name, "value": attachment.value}
            for attachment in refused.attachments
            if attachment.name != "evalmany.log.v1"
        ] == diagnostics["attachments"]
        log = next(
            attachment.value
            for attachment in refused.attachments
            if attachment.name == "evalmany.log.v1"
        )
        assert log["message"] == diagnostics["log"]["message"]
        assert log["data"] == diagnostics["log"]["data"]
        assert refused.metrics == diagnostics["metrics"]
        assert refused.trace_id == diagnostics["traceId"]
        assert list(refused.spans) == diagnostics["spans"]
        completed = next(
            event
            for event in events
            if event["type"] == "TrialCompleted" and event["caseId"] == row["skipCase"]
        )
        assert completed["metrics"] == diagnostics["metrics"]
        assert completed["traceId"] == diagnostics["traceId"]
        assert completed["spans"] == diagnostics["spans"]
    if clock_row is not None:
        assert refused.duration_ms == clock_row["durationMs"]
    histories = list(read_runs([path]))
    assert histories[0].problems == []
    assert histories[0].runs[0].complete


DOUBLES = json.loads((SPEC / "fixtures/usage-doubles.json").read_text("utf-8"))


@pytest.mark.parametrize("row", DOUBLES["rows"], ids=lambda row: row["name"])
@asynctest
async def test_tokens_add_as_doubles(row: dict[str, Any]) -> None:
    trials = iter(row["trials"])

    def task(case_id: str, ctx: TrialContext) -> str:
        if case_id == "a":
            for call in next(trials):
                ctx.add_usage(
                    input_tokens=call.get("inputTokens"), output_tokens=call.get("outputTokens")
                )
        return "ok"

    @scorer(name="pass", version="1")
    def passing(_: Any, __: Any, ___: TrialContext) -> ScoreValue:
        return ScoreValue(1, passed=True)

    result = await run_eval(
        EvalDefinition(
            "doubles",
            Dataset(cases=[EvalCase(id=case_id, input=case_id) for case_id in "abc"]),
            task,
            [passing],
            trials=len(row["trials"]),
            early_stop=False,
        ),
        token_budget=row["tokenBudget"],
    )
    assert result.summary.usage.input_tokens == row["usage"]["inputTokens"]
    assert result.summary.usage.output_tokens == row["usage"]["outputTokens"]
    assert result.summary.stopped_by == row.get("stoppedBy")
    assert len(result.cases[0].trials) == row.get("trialsOfA", len(row["trials"]))
    assert [case.outcome for case in result.cases] == row.get("outcomes", ["pass"] * 3)
