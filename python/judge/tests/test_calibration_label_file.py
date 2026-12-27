from __future__ import annotations

import asyncio
import json
from copy import deepcopy
from dataclasses import replace
from pathlib import Path
from typing import Any, cast

import pytest

from evalmany.core import EvalCase, ReadEvent, ReadRun, ScoreValue, TrialContext, read_runs, scorer
from evalmany.judge import LabelFile, calibrate, export_labels

_FIXTURES = Path(__file__).resolve().parents[3] / "spec/fixtures"
_FIXTURE = json.loads((_FIXTURES / "calibration-label-file.json").read_text(encoding="utf-8"))


def history(*attachments: str) -> ReadRun:
    return next(
        read_runs([_FIXTURES / "calibration-label-run.jsonl"], attachments=attachments)
    ).runs[0]


def test_exports_selected_redacted_trials_and_reports_the_cap() -> None:
    run = history("run")
    batch = export_labels(run)
    assert (batch.rows, batch.omitted, batch.skipped) == (6, 0, 2)
    assert [json.loads(line) for line in batch.jsonl.rstrip("\n").split("\n")] == _FIXTURE["rows"]
    limited = export_labels(run, limit=2)
    assert (limited.rows, limited.omitted, limited.skipped) == (2, 4, 2)
    assert limited.jsonl == "\n".join(batch.jsonl.split("\n")[:2]) + "\n"
    empty = export_labels(history())
    assert (empty.jsonl, empty.rows, empty.omitted, empty.skipped) == ("", 0, 0, 0)
    far = replace(
        run, attachments=[event for event in run.attachments if event.get("caseId") == "not-close"]
    )
    assert export_labels(far) == empty
    for limit in (0, 1001, 1.5, float("nan"), float("inf"), True):
        with pytest.raises(ValueError, match="limit must be a whole number from 1 to 1000"):
            export_labels(run, limit=limit)


def test_exports_first_100_eligible_trials_by_default_in_trial_order() -> None:
    run = history("run")
    completion = next(event for event in run.events if event.get("caseId") == "close")
    attachment = next(event for event in run.attachments if event.get("caseId") == "close")
    trials = range(101, 0, -1)
    attachments = []
    for trial in trials:
        copied = attachment.copy()
        copied["trial"] = trial
        attachments.append(copied)
    recorded = replace(
        run,
        events=[
            run.events[0],
            *(cast(ReadEvent, {**completion, "trial": trial}) for trial in trials),
        ],
        attachments=attachments,
    )
    batch = export_labels(recorded)
    assert (batch.rows, batch.omitted) == (100, 1)
    assert [json.loads(line)["trial"] for line in batch.jsonl.split("\n") if line] == list(
        range(1, 101)
    )


def test_calibrates_distinct_trials_from_the_run_not_the_edited_evidence() -> None:
    run = history("run")
    rows = export_labels(run).jsonl.rstrip("\n").split("\n")[2:4]
    edited = [
        json.dumps({**json.loads(line), "input": "edited", "output": "edited", "label": i == 1})
        for i, line in enumerate(rows)
    ]

    @scorer(name="review", version="1")
    async def judge(case: EvalCase[Any], output: object, ctx: TrialContext) -> ScoreValue:
        assert case.input == "[redacted]"
        if output == "first":
            assert list(ctx.spans) == [
                {
                    "name": "tool",
                    "spanId": "lookup",
                    "status": "ok",
                    "attributes": {"query": "[redacted]"},
                }
            ]
            return ScoreValue(value=0, passed=False)
        assert output == "second"
        assert not ctx.spans
        return ScoreValue(value=1, passed=True)

    report = asyncio.run(calibrate(judge, LabelFile(run, "\r\n".join(edited))))
    assert not report.errors
    assert report.agreement == 1
    assert [result.case_id for result in report.results] == [
        row["id"] for row in _FIXTURE["rows"][2:4]
    ]


def test_accepts_an_allowed_class_that_did_not_appear_in_the_run() -> None:
    run = history("run")
    first = export_labels(run, limit=1).jsonl
    edited = json.dumps({**json.loads(first), "label": "C"})

    @scorer(name="review", version="1")
    async def judge(_case: EvalCase[Any], _output: object, _ctx: TrialContext) -> ScoreValue:
        return ScoreValue(value=1, passed=True, data={"label": "C"})

    report = asyncio.run(calibrate(judge, LabelFile(run, edited, labels=["A", "B", "C"])))
    assert report.agreement == 1
    with pytest.raises(TypeError, match="row 1: label"):
        asyncio.run(calibrate(judge, LabelFile(run, edited, labels=["A", "B"])))


def test_validates_every_physical_row_before_calling_the_judge() -> None:
    run = history("run")
    calls = 0

    @scorer(name="review", version="1")
    async def judge(_case: EvalCase[Any], _output: object, _ctx: TrialContext) -> ScoreValue:
        nonlocal calls
        calls += 1
        return ScoreValue(value=1, passed=True)

    first = json.dumps({"id": _FIXTURE["rows"][2]["id"], "label": True})
    for refusal in _FIXTURE["refusals"]:
        with pytest.raises(TypeError, match=refusal["message"]):
            asyncio.run(calibrate(judge, LabelFile(run, f"{first}\n\t\n{refusal['suffix']}\n")))
    with pytest.raises(TypeError, match="no label rows"):
        asyncio.run(calibrate(judge, LabelFile(run, "\t\r\n")))
    assert calls == 0


def test_includes_the_lower_margin_despite_rounding() -> None:
    run = history("run")
    attachments = [event for event in run.attachments if event.get("caseId") == "rounding"]
    assert (
        json.loads(export_labels(replace(run, attachments=attachments)).jsonl)
        == _FIXTURE["rows"][4]
    )


def test_mutating_judge_sees_fresh_output_on_every_repeat_and_cannot_change_run() -> None:
    run = history("run")
    before = deepcopy(run)
    text = json.dumps({"id": _FIXTURE["rows"][1]["id"], "label": True})

    @scorer(name="review", version="1")
    async def judge(
        _case: EvalCase[Any], output: dict[str, dict[str, str]], _ctx: TrialContext
    ) -> ScoreValue:
        passed = output["answer"]["text"] == "visible\u2028text"
        output["answer"]["text"] = "changed by the judge"
        return ScoreValue(value=int(passed), passed=passed)

    report = asyncio.run(calibrate(judge, LabelFile(run, text), repeats=2))
    assert report.agreement == 1
    assert report.stability is not None
    assert not report.stability.unstable
    assert run == before


@pytest.mark.parametrize("form", ["test", None])
def test_refuses_test_or_unknown_provenance(form: str | None) -> None:
    recorded = history("run")
    start = dict(recorded.events[0])
    if form is None:
        start.pop("form")
    else:
        start["form"] = form
    run = replace(
        recorded,
        events=[cast(ReadEvent, start), *recorded.events[1:]],
        attachments=[event for event in recorded.attachments if event.get("caseId") == "close"],
    )
    fix = (
        "test-form body may score a value other than the recorded output; "
        "pass LabeledOutput rows to calibrate directly"
    )
    with pytest.raises(TypeError, match=fix):
        export_labels(run)

    @scorer(name="review", version="1")
    async def judge(_case: EvalCase[Any], _output: object, _ctx: TrialContext) -> ScoreValue:
        pytest.fail("the ambiguous run must be refused before scoring")

    text = json.dumps({"id": _FIXTURE["rows"][1]["id"], "label": True})
    with pytest.raises(TypeError, match=fix):
        asyncio.run(calibrate(judge, LabelFile(run, text)))
