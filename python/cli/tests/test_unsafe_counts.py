"""Counts in run files: the shared rows of `spec/fixtures/cli/unsafe-counts.json`."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

import pytest

from evalmany.cli._history.read import read_history
from evalmany.cli._history.trials import read_trials
from evalmany.cli._model._counts import UnsafeCountError
from evalmany.cli._model.summary import summarize_history
from evalmany.cli._model.types import SummaryOptions
from evalmany.cli._render.report import render_report

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
FIXTURE = json.loads((ROOT / "unsafe-counts.json").read_text(encoding="utf-8"))


def _events_of(spec: dict[str, Any]) -> list[dict[str, Any]]:
    """The events of a run, as the fixture describes them."""
    run_id = spec.get("id", "r1")
    time = spec.get("time", "2026-11-01T10:00:00.000Z")
    cases = spec.get("cases", [])

    def event(kind: str, **fields: Any) -> dict[str, Any]:
        return {"schemaVersion": 1, "runId": run_id, "time": time, "type": kind, **fields}

    events = [
        event(
            "RunStarted",
            evalName="e",
            dataset={"id": "d", "hash": f"sha256:{'0' * 64}", "size": len(cases)},
            library={"name": "@evalmany/core", "version": "0.1.0"},
            policy={"trials": 1, "verdict": "all", "earlyStop": False, "errorRetries": 0},
            labels={"model": "m"},
        )
    ]
    for case in cases:
        case_id = case["id"]
        events.append(event("CaseStarted", caseId=case_id, tags=[]))
        for number, trial in enumerate(case.get("trials", []), start=1):
            events.append(event("TrialStarted", caseId=case_id, trial=number))
            fields = {"outcome": "pass", "scores": [], "durationMs": 1, **trial}
            events.append(event("TrialCompleted", caseId=case_id, trial=number, **fields))
        events.append(
            event(
                "CaseCompleted",
                caseId=case_id,
                outcome=case.get("outcome", "pass"),
                passes=case.get("passes", 1),
                failures=case.get("failures", 0),
                errors=case.get("errors", 0),
            )
        )
    events.append(event("RunCompleted", summary=spec.get("summary", {"ok": True})))
    return events


def _set_path(event: dict[str, Any], path: str, value: Any, literals: dict[str, str]) -> None:
    """Sets a dotted path of an event. A `{ literal }` value stays a marker until the file is
    written."""
    *names, last = path.split(".")
    node = event
    for name in names:
        node = node[name]
    if isinstance(value, dict) and set(value) == {"literal"}:
        marker = f"@literal:{len(literals)}"
        literals[marker] = value["literal"]
        node[last] = marker
    else:
        node[last] = value


def _json_lines(events: list[dict[str, Any]], literals: dict[str, str]) -> str:
    """JSON Lines of the events, with each literal marker replaced by the text of its number."""
    lines = []
    for event in events:
        line = json.dumps(event, separators=(",", ":"))
        for marker, literal in literals.items():
            line = line.replace(f'"{marker}"', literal)
        lines.append(line)
    return "\n".join(lines)


def _value_at(root: Any, path: str) -> Any:
    """The value at a dotted path: a list takes its items by position."""
    node = root
    for name in path.split("."):
        node = node[int(name)] if isinstance(node, list) else node[name]
    return node


def _assert_values(history: dict[str, Any], expected: dict[str, Any]) -> None:
    for path, value in expected.items():
        found = _value_at(history, path)
        assert found == value, path
        assert type(found) is type(value), path


def _report(file: Path) -> dict[str, Any]:
    """What the report does with a history: read it, summarize it by model, and total each
    series."""
    history = read_history([str(file)])
    summary = summarize_history(history["runs"], SummaryOptions(by=["model"]))
    render_report(summary, lambda _warning: None)
    return dict(history)


@pytest.mark.parametrize("row", FIXTURE["fields"], ids=lambda row: row["name"])
def test_count_fields(row: dict[str, Any], tmp_path: Path) -> None:
    file = tmp_path / "run.jsonl"
    events = _events_of(copy.deepcopy(FIXTURE["base"]))
    literals: dict[str, str] = {}
    for path, value in row["set"].items():
        _set_path(events[row["line"] - 1], path, value, literals)
    file.write_text(_json_lines(events, literals), encoding="utf-8")
    history = read_history([str(file)])
    assert history["warnings"] == [text.replace("{file}", str(file)) for text in row["warnings"]]
    assert len(history["runs"]) == row["runs"]
    _assert_values(dict(history), row.get("expect", {}))


@pytest.mark.parametrize("row", FIXTURE["scenarios"], ids=lambda row: row["name"])
def test_count_totals(row: dict[str, Any], tmp_path: Path) -> None:
    file = tmp_path / "history.jsonl"
    events = [event for run in row["runs"] for event in _events_of(run)]
    file.write_text(_json_lines(events, {}), encoding="utf-8")
    if row["message"] is None:
        _assert_values(_report(file), row.get("expect", {}))
        return
    with pytest.raises(UnsafeCountError) as raised:
        _report(file)
    assert str(raised.value) == row["message"]
    context = row["context"]
    assert raised.value.context == (
        None if context is None else context.replace("{file}", str(file))
    )


def test_a_log_of_a_trial_number_above_the_limit_is_ignored_with_a_warning(
    tmp_path: Path,
) -> None:
    file = tmp_path / "unsafe-trial-logs.jsonl"
    envelope = {"schemaVersion": 1, "runId": "r5", "time": "2026-10-01T00:00:00.000Z"}

    def trial(number: int) -> list[dict[str, Any]]:
        return [
            {**envelope, "type": "TrialStarted", "caseId": "a", "trial": number},
            {
                **envelope,
                "type": "AttachmentAdded",
                "caseId": "a",
                "trial": number,
                "name": "evalmany.log.v1",
                "value": {"sequence": 1, "offsetMs": 0, "message": "hello"},
            },
        ]

    started = {
        **envelope,
        "type": "RunStarted",
        "evalName": "e",
        "dataset": {"id": "d", "hash": f"sha256:{'0' * 64}", "size": 1},
        "library": {"name": "@evalmany/core", "version": "0.0.0"},
        "policy": {"trials": 1, "verdict": "all", "earlyStop": True, "errorRetries": 0},
        "labels": {},
    }
    events = [started, *trial(2**53 - 1), *trial(2**53)]
    file.write_text("\n".join(json.dumps(event) for event in events), encoding="utf-8")
    warnings: list[str] = []
    trials = read_trials(read_history([str(file)])["runs"], warnings.append)
    assert warnings == [
        f"{file}: run r5: 1 malformed or over-limit evalmany.log.v1 attachment(s); skipped"
    ]
    records = trials["r5"]["a"]
    assert [(record["trial"], len(record.get("logs", []))) for record in records] == [
        (2**53 - 1, 1)
    ]
