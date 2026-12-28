"""The Markdown report of `evalmany report`, byte for byte as the TypeScript command line writes it.

The rows of `spec/fixtures/cli/report-cases.json` hold histories in a compact form. A test expands a
row into files, runs `evalmany report` on them, and compares the output with the file that the
TypeScript command line wrote (`spec/cli.md` describes the rows). The other tests check the rules
of text length and of the byte budget of the trace evidence against TypeScript.
"""

from __future__ import annotations

import json
import os
from collections.abc import Callable
from pathlib import Path
from typing import Any, Literal

import pytest

from evalmany.cli import main
from evalmany.cli._history.types import TrialRecord
from evalmany.cli._model.summary import summarize_history
from evalmany.cli._model.types import SummaryOptions
from evalmany.cli._render._html_evidence import HtmlEvidence, _trace
from evalmany.cli._render.limits import bounded, short_text, utf8_length
from evalmany.cli._render.report import _source_path, render_report
from evalmany.cli._render.trace import TraceBudget, trace_markdown
from evalmany.core.internal import parse_time
from python.core.tests.growth import LIMIT, growth

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
ROWS = json.loads((ROOT / "report-cases.json").read_text(encoding="utf-8"))
LOG = "evalmany.log.v1"


def _fill(value: Any, n: int) -> Any:
    """The strings of a copy: `{n}` is its number, and a string that is `{n}` is the number."""
    if isinstance(value, str):
        return n if value == "{n}" else value.replace("{n}", str(n))
    if isinstance(value, list):
        return [_fill(item, n) for item in value]
    if isinstance(value, dict):
        return {key: _fill(item, n) for key, item in value.items()}
    return value


def _expand(value: Any) -> Any:
    """Replaces each object of a list that has `repeat` by its copies. Inner lists expand first."""
    if isinstance(value, dict):
        return {key: _expand(item) for key, item in value.items()}
    if not isinstance(value, list):
        return value
    items: list[Any] = []
    for item in map(_expand, value):
        if isinstance(item, dict) and "repeat" in item:
            copy = {key: part for key, part in item.items() if key not in ("repeat", "from")}
            first = item.get("from", 1)
            items.extend(_fill(copy, first + index) for index in range(item["repeat"]))
        else:
            items.append(item)
    return items


def _time(minute: int) -> str:
    return f"2026-11-01T{minute // 60:02d}:{minute % 60:02d}:00.000Z"


def _outcome(trials: list[str]) -> str:
    if all(result == "pass" for result in trials):
        return "pass"
    return "error" if all(result == "error" for result in trials) else "fail"


def _trial_events(item: dict[str, Any], outcome: str, trial: int) -> list[dict[str, Any]]:
    completed: dict[str, Any] = {
        "type": "TrialCompleted",
        "caseId": item["id"],
        "trial": trial,
        "outcome": outcome,
        "scores": item.get("scores", []),
        "durationMs": item.get("durationMs", 100),
    }
    if "usage" in item:
        completed["usage"] = item["usage"]
    if "scorerUsage" in item:
        completed["usageBy"] = {"scorers": item["scorerUsage"]}
    if "metrics" in item:
        completed["metrics"] = item["metrics"]
    if "spans" in item and trial == 1:
        completed["spans"] = item["spans"]
    return [{"type": "TrialStarted", "caseId": item["id"], "trial": trial}, completed]


def _case_events(item: dict[str, Any]) -> list[dict[str, Any]]:
    case_id = item["id"]
    trials = item.get("trials", ["pass"])
    events: list[dict[str, Any]] = [
        {"type": "CaseStarted", "caseId": case_id, "tags": item.get("tags", [])}
    ]
    for number, outcome in enumerate(trials, start=1):
        events.extend(_trial_events(item, outcome, number))
    unfinished = range(len(trials) + 1, len(trials) + item.get("unfinished", 0) + 1)
    events.extend({"type": "TrialStarted", "caseId": case_id, "trial": n} for n in unfinished)
    events.extend(
        {"type": "AttachmentAdded", "caseId": case_id, "trial": 1, "name": LOG, **attachment}
        for attachment in item.get("attachments", [])
    )
    done: dict[str, Any] = {
        "type": "CaseCompleted",
        "caseId": case_id,
        "outcome": item.get("outcome", _outcome(trials)),
    }
    if "reason" in item:
        done["reason"] = item["reason"]
    counts = {"passes": "pass", "failures": "fail", "errors": "error"}
    done.update({name: trials.count(result) for name, result in counts.items()})
    return [*events, done]


def _run_events(run: dict[str, Any], position: int) -> list[dict[str, Any]]:
    base = {
        "schemaVersion": 1,
        "runId": f"00000000-0000-4000-8000-{position:012d}",
        "time": run.get("time", _time(run.get("minute", 600))),
    }
    dataset_hash = "sha256:" + run.get("dataset", "a") * 64
    started = {
        **base,
        "type": "RunStarted",
        "evalName": run.get("evalName", "classify"),
        "dataset": {"id": "tickets", "hash": dataset_hash, "size": run.get("size", 3)},
        **({"sample": run["sample"]} if "sample" in run else {}),
        "library": {"name": "@evalmany/core", "version": "0.1.0"},
        "policy": {
            "trials": run.get("trials", 1),
            "verdict": run.get("verdict", "all"),
            "earlyStop": run.get("earlyStop", False),
            "errorRetries": 0,
        },
        "labels": run.get("labels", {}),
    }
    events = [started]
    events.extend(
        {**base, **event} for item in run.get("cases", []) for event in _case_events(item)
    )
    if run.get("complete", True):
        summary = {"cases": {}, "checks": {}, "ok": True, "durationMs": 1}
        events.append({**base, "type": "RunCompleted", "summary": summary})
    return events


def _history_files(row: dict[str, Any]) -> dict[str, list[dict[str, Any]]]:
    """The events of each file of a row, by file name, in order of first use."""
    files: dict[str, list[dict[str, Any]]] = {}
    for position, run in enumerate(_expand(row["runs"]), start=1):
        files.setdefault(run.get("file", "a.jsonl"), []).extend(_run_events(run, position))
    return files


def _span(span_id: str, name: str, parent: str | None = None, **fields: Any) -> dict[str, Any]:
    span = {"name": name, "spanId": span_id, "status": "ok", "attributes": {}, **fields}
    if parent is not None:
        span["parentSpanId"] = parent
    return span


@pytest.mark.parametrize("format", ["markdown", "html"])
def test_trace_rendering_scales_with_the_number_of_tool_calls(
    format: Literal["markdown", "html"],
) -> None:
    def trace_of(size: int) -> Callable[[], None]:
        trial: TrialRecord = {
            "trial": 1,
            "outcome": "pass",
            "scores": [],
            "spans": (
                _span("root", "root"),
                *(
                    _span(
                        f"s-{index}",
                        f"tool {index}",
                        "root",
                        attributes={
                            "gen_ai.operation.name": "execute_tool",
                        },
                    )
                    for index in range(size)
                ),
            ),
        }

        def render_markdown() -> None:
            assert "tool 1" in trace_markdown(trial, TraceBudget())[2]

        def render_html() -> None:
            html = _trace(trial, HtmlEvidence())
            assert "<summary>Trace</summary>" in html
            assert "tool 1" in html

        return render_markdown if format == "markdown" else render_html

    # The bounded HTML output has a fixed rendering cost. Use enough spans to measure the
    # work that happens before it builds the output.
    small = 2_000 if format == "html" else 500
    assert growth(trace_of, small=small, large=8 * small) < LIMIT


@pytest.mark.parametrize("row", ROWS, ids=lambda row: row["name"])
def test_report_matches_typescript(
    row: dict[str, Any],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    files = _history_files(row)
    (tmp_path / "hist").mkdir()
    for name, events in files.items():
        lines = "".join(json.dumps(event) + "\n" for event in events)
        (tmp_path / "hist" / name).write_bytes(lines.encode("utf-8"))
    monkeypatch.chdir(tmp_path)
    code = main(["report", *(f"hist/{name}" for name in files), *row["args"]])
    output = capsys.readouterr()
    assert code == 0, output.err
    assert output.err == "".join(f"{line}\n" for line in row["stderr"])
    assert output.out.encode("utf-8") == (ROOT / row["expected"]).read_bytes()


@pytest.mark.parametrize(
    ("options", "expected"),
    [
        (
            SummaryOptions(),
            "## evalmany report\n\n0 evals, 0 runs. Series by model · prompt.\n\n"
            "No runs to report.\n",
        ),
        (
            SummaryOptions(by=[], since=parse_time("2026-11-01T00:00:00Z"), last=3, k=[1, 3]),
            "## evalmany report\n\n0 evals, 0 runs. One series per eval. Window: runs that started "
            "at or after 2026-11-01 00:00 UTC, the latest 3 runs per series.\n\n"
            "No runs to report.\n",
        ),
    ],
)
def test_a_summary_without_runs_has_a_notice(options: SummaryOptions, expected: str) -> None:
    warnings: list[str] = []
    assert render_report(summarize_history([], options), warnings.append) == expected
    assert warnings == []


@pytest.mark.parametrize(
    ("separator", "file", "shown"),
    [("\\", "hist\\a\\b.jsonl", "hist/a/b.jsonl"), ("/", "hist/a\\b.jsonl", "hist/a\\b.jsonl")],
)
def test_a_file_is_shown_with_slashes_between_its_parts(
    separator: str, file: str, shown: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(os, "sep", separator)
    assert _source_path(file) == shown


@pytest.mark.parametrize(
    ("text", "size"),
    [
        ("", 0),
        ("a", 1),
        ("é", 2),
        ("€", 3),
        ("😀", 4),
        ("\ud800", 3),
        (chr(0xDC00), 3),
        ("a\ud83dz", 5),
    ],
)
def test_a_lone_surrogate_takes_three_bytes(text: str, size: int) -> None:
    assert utf8_length(text) == size


@pytest.mark.parametrize(
    ("text", "max_bytes", "kept"),
    [
        ("a&b", 7, "a&b"),
        ("a&b", 6, "a&"),
        ("a&b", 5, "a"),
        ('"""', 12, '""'),
        ('"""', 11, '"'),
        ("<>", 8, "<>"),
        ("<>", 7, "<"),
        ("''", 10, "''"),
        ("''", 9, "'"),
        ("éé€😀", 11, "éé€😀"),
        ("éé€😀", 7, "éé€"),
        ("éé€😀", 4, "éé"),
        ("éé€😀", 2, "é"),
        ("a\ud800b", 4, "a\ud800"),
        ("a\ud800b", 3, "a"),
        ("😀😀", 8, "😀😀"),
        ("😀😀", 7, "😀"),
        ("abc", 0, ""),
        ("", 5, ""),
    ],
)
def test_bounded_counts_the_bytes_that_html_would_write(
    text: str, max_bytes: int, kept: str
) -> None:
    assert bounded(text, max_bytes) == kept


@pytest.mark.parametrize(
    ("text", "shown"),
    [
        ("", ""),
        ("a" * 300, "a" * 300),
        ("a" * 301, "a" * 300 + "…"),
        ("😀" * 300, "😀" * 300),
        ("😀" * 301, "😀" * 300 + "…"),
        ("&" * 5000, "&" * 300 + "…"),
        ('"' * 700, '"' * 300 + "…"),
        ("é" * 299 + "😀x", "é" * 299 + "😀…"),
    ],
)
def test_a_long_text_shows_its_first_300_characters(text: str, shown: str) -> None:
    assert short_text(text) == shown


_ROOT = "- model root [ok]; id s1; parent none; start +0 ms; end +5 ms; duration 5 ms"
_CHILD = "  - other child [ok]; id s2; parent s1; Times not recorded"
_THIRD = "- other third [error]; id s3; parent none; Times not recorded; error.message: boom"
_ONE = "- Log #1 +0 ms: one"
_TWO = '- Log #2 +1.5 ms: two; data: {"a":1}'
_THREE = "- Log #3 +2 ms: three"


def _omitted(kind: str, count: int) -> str:
    return f"- {count} {kind}(s) omitted; see source JSONL."


@pytest.mark.parametrize(
    ("remaining", "lines", "left", "counted"),
    [
        (0, [], 0, (3, 3)),
        (127, [_omitted("span", 3), _omitted("log", 3)], 50, (0, 0)),
        (200, [_ONE, _TWO, _omitted("span", 3), _omitted("log", 1)], 66, (0, 0)),
        (250, [_ROOT, _ONE, _omitted("span", 2), _omitted("log", 2)], 76, (0, 0)),
        (300, [_ROOT, _CHILD, _ONE, _omitted("span", 1), _omitted("log", 2)], 67, (0, 0)),
        (400, [_ROOT, _CHILD, _THIRD, _ONE, _omitted("log", 2)], 123, (0, 0)),
        (450, [_ROOT, _CHILD, _THIRD, _ONE, _TWO, _THREE], 152, (0, 0)),
        (5000, [_ROOT, _CHILD, _THIRD, _ONE, _TWO, _THREE], 4702, (0, 0)),
    ],
)
def test_trace_lines_take_the_bytes_that_are_left(
    remaining: int, lines: list[str], left: int, counted: tuple[int, int]
) -> None:
    trial: TrialRecord = {
        "trial": 1,
        "outcome": "pass",
        "spans": (
            _span("s1", "root", start=0, end=5, attributes={"gen_ai.operation.name": "chat"}),
            _span("s2", "child", "s1"),
            _span("s3", "third", status="error", attributes={"error.message": "boom"}),
        ),
        "logs": [
            {"sequence": 1, "offsetMs": 0, "message": "one"},
            {"sequence": 2, "offsetMs": 1.5, "message": "two", "data": {"a": 1}},
            {"sequence": 3, "offsetMs": 2, "message": "three"},
        ],
    }
    budget = TraceBudget(remaining=remaining)
    assert trace_markdown(trial, budget) == lines
    assert (budget.remaining, budget.omitted_spans, budget.omitted_logs) == (left, *counted)
