"""Reader validation, warning limits and first recorded error evidence."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from types import FrameType
from typing import Any

import pytest

from trialkit.cli import main
from trialkit.cli._history.decode import decode_event
from trialkit.cli._history.read import read_history
from trialkit.cli._history.trials import read_trials
from trialkit.cli._model.compare import compare_runs
from trialkit.cli._model.types import CompareOptions


def _event(run: str, kind: str, **fields: Any) -> dict[str, Any]:
    common = {"schemaVersion": 1, "runId": run, "time": "2026-11-01T10:00:00.000Z", "type": kind}
    defaults: dict[str, dict[str, Any]] = {
        "RunStarted": {
            "evalName": "validation",
            "labels": {"model": "m"},
            "dataset": {"id": "cases", "hash": "sha256:" + "a" * 64, "size": 1},
            "policy": {"trials": 3, "verdict": "all", "earlyStop": False, "errorRetries": 0},
            "library": {"name": "trialkit-core", "version": "1"},
        },
        "CaseStarted": {"caseId": "case", "tags": []},
        "TrialCompleted": {
            "caseId": "case",
            "trial": 1,
            "outcome": "pass",
            "durationMs": 1,
            "scores": [{"name": "exact", "version": "1", "value": 1, "pass": True}],
        },
        "CaseCompleted": {
            "caseId": "case",
            "outcome": "pass",
            "passes": 1,
            "failures": 0,
            "errors": 0,
        },
        "CheckCompleted": {"name": "check", "outcome": "pass"},
        "RunCompleted": {"summary": {"ok": True}},
    }
    return {**common, **defaults[kind], **fields}


def _write(path: Path, events: list[dict[str, Any]]) -> str:
    path.write_text("\n".join(json.dumps(event) for event in events) + "\n", encoding="utf-8")
    return str(path)


def test_each_candidate_is_decoded_once_even_if_the_reader_later_drops_it(
    tmp_path: Path,
) -> None:
    fixture = (
        Path(__file__).resolve().parents[3]
        / "spec/fixtures/cli/replay-reports/optional-spans.jsonl"
    )
    events = [json.loads(line) for line in fixture.read_text(encoding="utf-8").splitlines()]
    trial = next(event for event in events if event["type"] == "TrialCompleted")
    other = [{**event, "runId": "unselected"} for event in events]
    first = _write(tmp_path / "a.jsonl", [*events, {**trial, "trial": 2}, *other])
    copy = _write(tmp_path / "b.jsonl", events)
    calls = 0

    def profile(frame: FrameType, event: str, _arg: object) -> None:
        nonlocal calls
        if event == "call" and frame.f_code is decode_event.__code__:
            calls += 1

    previous = sys.getprofile()
    sys.setprofile(profile)
    try:
        history = read_history([first, copy])
        assert calls == 3 * len(events) + 1
        assert [run["runId"] for run in history["runs"]] == ["recorded", "unselected"]
        warnings = "\n".join(history["warnings"])
        assert "an event after RunCompleted" in warnings
        assert "spans omitted" in warnings
        assert "is also in" in warnings

        calls = 0
        selected = history["runs"][0]
        trial_warnings: list[str] = []
        trials = read_trials([selected, {**selected, "file": copy}], trial_warnings.append)
        assert not trial_warnings
        assert calls == 2 * len(events) + 1
        assert trials == {"recorded": {"A": [{"trial": 1, "outcome": "fail"}]}}
    finally:
        sys.setprofile(previous)


_SCORE = {"name": "exact", "version": "1", "value": 1, "pass": True}


@pytest.mark.parametrize(
    ("kind", "fields", "reason"),
    [
        ("RunStarted", {"labels": {"model": 5}}, 'invalid label "model"'),
        ("RunStarted", {"labels": None}, "RunStarted has no labels"),
        ("CaseStarted", {"tags": ["valid", 5]}, "invalid tags"),
        ("TrialCompleted", {"scores": [{**_SCORE, "value": 1.5}]}, "invalid score value"),
        ("TrialCompleted", {"scores": [{**_SCORE, "pass": "yes"}]}, "invalid score pass"),
        ("TrialCompleted", {"scores": [{**_SCORE, "reason": None}]}, "invalid score reason"),
        ("TrialCompleted", {"outcome": "skip"}, "invalid outcome"),
        ("CaseCompleted", {"reason": None}, "invalid reason"),
        ("CaseCompleted", {"inputHash": ""}, "invalid inputHash"),
        ("CheckCompleted", {"name": 5}, "invalid name"),
        ("CheckCompleted", {"outcome": "xfail"}, "invalid outcome"),
        ("CheckCompleted", {"reason": 5}, "invalid reason"),
        ("RunCompleted", {"summary": {"ok": "yes"}}, "invalid summary.ok"),
        ("RunCompleted", {"summary": {"ok": True, "stoppedBy": ""}}, "invalid summary.stoppedBy"),
        (
            "RunCompleted",
            {"summary": {"ok": True, "error": {"errorClass": "other", "message": "x"}}},
            "invalid errorClass",
        ),
        (
            "RunCompleted",
            {"summary": {"ok": True, "error": {"errorClass": "misuse"}}},
            "invalid summary.error",
        ),
    ],
)
def test_invalid_consumed_fields_are_skipped_without_losing_other_runs(
    tmp_path: Path, kind: str, fields: dict[str, Any], reason: str
) -> None:
    events = [_event("good", "RunStarted"), _event("good", "RunCompleted")]
    if kind != "RunStarted":
        events.append(_event("bad", "RunStarted"))
    line = len(events) + 1
    events.append(_event("bad", kind, **fields))
    if kind != "CaseCompleted":
        events.append(_event("bad", "CaseCompleted"))
    if kind != "RunCompleted":
        events.append(_event("bad", "RunCompleted"))
    path = _write(tmp_path / "history.jsonl", events)
    history = read_history([path])
    detail = reason if reason.startswith(kind) else f"{kind}: {reason}"
    assert f"{path}: line {line}: {detail}; skipped" in history["warnings"]
    runs = {run["runId"]: run for run in history["runs"]}
    assert runs["good"]["completed"] is True
    if kind == "RunStarted":
        assert "bad" not in runs
    else:
        assert runs["bad"]["completed"] is (kind != "RunCompleted")
        if kind == "TrialCompleted":
            assert runs["bad"]["trials"] == 0
        if kind == "CheckCompleted":
            assert runs["bad"]["checks"] == []


def test_only_first_three_invalid_lines_are_named_and_bad_completion_stays_incomplete(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    events = [_event("r", "RunStarted")]
    events.extend(_event("r", "TrialCompleted", scores=[{**_SCORE, "value": 2}]) for _ in range(5))
    events.append(_event("r", "CaseCompleted"))
    events.append(_event("r", "RunCompleted", summary={"ok": "yes"}))
    path = _write(tmp_path / "invalid.jsonl", events)
    history = read_history([path])
    assert history["warnings"] == [
        *(
            f"{path}: line {line}: TrialCompleted: invalid score value; skipped"
            for line in (2, 3, 4)
        ),
        f"{path}: 3 more invalid lines; skipped",
    ]
    assert len(history["runs"]) == 1
    assert history["runs"][0]["completed"] is False
    assert len(history["runs"][0]["cases"]) == 1
    assert main(["report", path, "--format=json"]) == 0
    captured = capsys.readouterr()
    assert "3 more invalid lines" in captured.err
    assert json.loads(captured.out)["evals"][0]["series"][0]["runs"][0]["completed"] is False


@pytest.mark.parametrize("first_has_message", [False, True])
def test_first_recorded_error_class_and_message_or_case_fallback_are_used(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], *, first_has_message: bool
) -> None:
    base = _write(
        tmp_path / "base.jsonl",
        [
            _event("base", "RunStarted"),
            _event("base", "CaseStarted"),
            _event("base", "CaseCompleted"),
            _event("base", "RunCompleted"),
        ],
    )
    first: dict[str, Any] = {"errorClass": "misuse"}
    if first_has_message:
        first["error"] = {"name": "E", "message": "first /private/token"}
    head = _write(
        tmp_path / "head.jsonl",
        [
            _event("head", "RunStarted"),
            _event("head", "CaseStarted"),
            _event("head", "TrialCompleted", outcome="error", scores=[], **first),
            _event(
                "head",
                "TrialCompleted",
                trial=2,
                outcome="error",
                scores=[],
                errorClass="infrastructure",
                error={"name": "E", "message": "second /private/secret"},
            ),
            _event(
                "head",
                "CaseCompleted",
                outcome="error",
                passes=0,
                failures=0,
                errors=2,
                reason="fallback /private/case",
            ),
            _event("head", "RunCompleted"),
        ],
    )
    before = read_history([base])["runs"]
    after = read_history([head])["runs"]
    result = compare_runs(before, after, CompareOptions(gate_rate=False))
    series = result["notCompared"][0]["comparison"]
    assert series["errors"][0]["errorClass"] == "misuse"
    assert series["errors"][0]["message"] == (
        "first [path]" if first_has_message else "fallback [path]"
    )
    assert "private" not in json.dumps(result)
    assert main(["compare", base, head, "--format=json", "--fail-on-regression"]) == 1
    captured = capsys.readouterr()
    assert "private" not in captured.out
    assert "private" not in captured.err
