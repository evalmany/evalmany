"""Recorded error classes and bounded messages through both the model and command."""

from __future__ import annotations

import json
import re
from collections import Counter
from pathlib import Path
from typing import Any

import pytest

from evalmany.cli import main
from evalmany.cli._history.read import read_history
from evalmany.cli._model.compare import compare_runs
from evalmany.cli._model.types import CompareOptions, Comparison
from evalmany.cli._render.comparison import render_comparison
from evalmany.cli._render.document import escape_markdown

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
ERROR_CASES = json.loads((ROOT / "error-reasons.json").read_text(encoding="utf-8"))
TINY_GATE_DIAGNOSTIC = json.loads((ROOT / "tiny-rate-gate.json").read_text(encoding="utf-8"))[
    "diagnostic"
]
ROWS = ERROR_CASES["cases"]
FLIP = ERROR_CASES["flipRedaction"]
for _row in ROWS:
    for _token, _path in (
        ("{unc-path}", r"\\server\private\cases.json"),
        ("{windows-spaces-path}", r"C:\Users\Jane Doe\secret.txt"),
        ("{posix-spaces-path}", "/home/Jane Doe/secret.txt"),
        ("{file-url}", "file:///C:/Users/Jane%20Doe/secret.txt"),
        ("{adjacent-windows-path}", r"C:\a b\c"),
    ):
        if "message" in _row:
            _row["message"] = _row["message"].replace(_token, _path)


def history(path: Path, row: dict[str, Any], side: str, kind: str, mode: str) -> str:
    common = {"schemaVersion": 1, "runId": path.stem, "time": "2026-11-01T10:00:00.000Z"}
    classification = {"errorClass": row["errorClass"]} if "errorClass" in row else {}
    events: list[dict[str, Any]] = [
        {
            **common,
            "type": "RunStarted",
            "evalName": row["name"],
            "labels": {},
            "dataset": {
                "id": "cases",
                "hash": "sha256:" + "a" * 64,
                "size": 1 if mode.startswith("all-error") else 2,
            },
            "policy": {"trials": 3, "verdict": "all", "earlyStop": False, "errorRetries": 0},
            "library": {"name": "evalmany-core", "version": "0.1.0"},
        }
    ]
    for case_id in ["problem"] if mode.startswith("all-error") else ["control", "problem"]:
        if mode == "added" and side == "base" and case_id == "problem":
            continue
        error_side = "base" if "improvement" in mode else "head"
        errored = (
            kind == "case" and case_id == "problem" and (side == error_side or mode == "repeated")
        )
        skipped = kind == "check" and mode.startswith("all-error") and side == "head"
        tags = (
            ["regression"] if kind == "case" and row.get("tagged") and case_id == "problem" else []
        )
        events.extend(
            [
                {**common, "type": "CaseStarted", "caseId": case_id, "tags": tags},
                {**common, "type": "TrialStarted", "caseId": case_id, "trial": 1},
                {
                    **common,
                    "type": "TrialCompleted",
                    "caseId": case_id,
                    "trial": 1,
                    "outcome": "error" if errored else "pass",
                    "scores": [],
                    "durationMs": 0,
                    **(classification if errored else {}),
                    **(
                        {"error": {"name": "Error", "message": row["message"]}}
                        if errored and "message" in row
                        else {}
                    ),
                },
                {
                    **common,
                    "type": "CaseCompleted",
                    "caseId": case_id,
                    "outcome": "error" if errored else "skip" if skipped else "pass",
                    "passes": 0 if errored or skipped else 3,
                    "failures": 0,
                    "errors": 1 if errored else 0,
                    **({"reason": row["caseReason"]} if errored and "caseReason" in row else {}),
                    **(
                        {"reason": row["qualityReason"]}
                        if not errored and "qualityReason" in row
                        else {}
                    ),
                    "inputHash": "sha256:"
                    + (
                        "b"
                        if mode == "changed-input" and side == "head" and case_id == "problem"
                        else "a"
                    )
                    * 64,
                },
            ]
        )
    if kind == "check" and not (mode == "added" and side == "base"):
        errored = side == ("base" if "improvement" in mode else "head") or mode == "repeated"
        events.append(
            {
                **common,
                "type": "CheckCompleted",
                "name": "quality",
                "outcome": "error" if errored else "pass",
                **(classification if errored else {}),
                **({"reason": row["message"]} if errored and "message" in row else {}),
                **(
                    {"reason": row["qualityReason"]}
                    if not errored and "qualityReason" in row
                    else {}
                ),
            }
        )
    cases = Counter(e["outcome"] for e in events if e["type"] == "CaseCompleted")
    checks = Counter(e["outcome"] for e in events if e["type"] == "CheckCompleted")
    events.append(
        {
            **common,
            "type": "RunCompleted",
            "summary": {"ok": True, "durationMs": 0, "cases": dict(cases), "checks": dict(checks)},
        }
    )
    path.write_bytes(("\n".join(json.dumps(event) for event in events) + "\n").encode("utf-8"))
    return str(path)


def compare(
    tmp_path: Path, row: dict[str, Any], kind: str, mode: str = "paired"
) -> tuple[str, str, Comparison]:
    base = history(tmp_path / "base.jsonl", row, "base", kind, mode)
    head = history(tmp_path / "head.jsonl", row, "head", kind, mode)
    before, after = read_history([base]), read_history([head])
    assert before["warnings"] == []
    assert after["warnings"] == []
    model = compare_runs(
        before["runs"], after["runs"], CompareOptions(min_coverage=0.5, gate_rate=False)
    )
    return base, head, model


@pytest.mark.parametrize("kind", ["case", "check"])
@pytest.mark.parametrize("mode", ["paired", "all-error", "improvement", "all-error-improvement"])
def test_redacts_flip_records_everywhere(
    kind: str, mode: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    base = history(tmp_path / "base.jsonl", FLIP, "base", kind, mode)
    head = history(tmp_path / "head.jsonl", FLIP, "head", kind, mode)
    before, after = read_history([base]), read_history([head])
    original = json.dumps([before["runs"], after["runs"]])
    model = compare_runs(
        before["runs"], after["runs"], CompareOptions(min_coverage=0.5, gate_rate=False)
    )
    assert json.dumps([before["runs"], after["runs"]]) == original
    series = model["evals"][0] if model["evals"] else model["notCompared"][0]["comparison"]
    flip: Any = series["flips"][0] if kind == "case" else series["checkFlips"][0]
    error_side = "base" if "improvement" in mode else "head"
    other_side = "head" if error_side == "base" else "base"
    if kind == "case":
        assert flip[error_side]["error"]["message"] == FLIP["expectedMessage"]
        assert flip[error_side]["reason"] == FLIP["expectedCaseReason"]
    else:
        assert flip[error_side]["reason"] == FLIP["expectedMessage"]
    assert flip[other_side]["reason"] == FLIP["qualityReason"]
    for fmt in ("text", "markdown", "json"):
        main(["compare", base, head, "--format", fmt, "--no-gate-rate"])
        output = capsys.readouterr()
        assert "/private/" not in output.out
        assert "private-token" not in output.out
        assert "private-reason" not in output.out
        assert "/private/" not in output.err


@pytest.mark.parametrize("kind", ["case", "check"])
@pytest.mark.parametrize("row", ROWS, ids=lambda row: row["name"])
def test_recorded_error_categories(
    row: dict[str, Any], kind: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    base, head, model = compare(tmp_path, row, kind)
    assert model["failed"] is True
    assert model["failureCategories"] == [row["category"]]
    series = model["evals"][0]
    assert series["failureCategories"] == [row["category"]]
    assert series["errors"] == [
        {
            "kind": kind,
            "name": "problem" if kind == "case" else "quality",
            "errorClass": row.get("errorClass", "unclassified"),
            "message": row["expectedMessage"],
        }
    ]
    assert series["failure"] is not None
    assert series["failure"]["cases"] == []
    assert series["failure"]["checks"] == []
    for format in ("text", "markdown"):
        output = render_comparison(model, format)
        assert f"errors ({row.get('errorClass', 'unclassified')})" in output
        expected = (
            escape_markdown(row["expectedMessage"])
            if format == "markdown"
            else row["expectedMessage"]
        )
        assert expected in output
        assert re.search(r"\bregression\b", output.replace(TINY_GATE_DIAGNOSTIC, ""), re.I) is None
        assert "private" not in output
        assert "stack" not in output
        assert "(1 cases," not in output
        if row["name"] == "markdown" and format == "markdown":
            assert r"\<unavailable\> \| \*\*retry\*\* \[link\] \& \`code\`" in output
    code = main(
        [
            "compare",
            base,
            head,
            "--format",
            "json",
            "--fail-on-regression",
            "--min-coverage",
            "0.5",
            "--no-gate-rate",
        ]
    )
    captured = capsys.readouterr()
    assert code == 1, captured.err
    parsed = json.loads(captured.out)
    assert parsed["failureCategories"] == [row["category"]]
    assert parsed["evals"][0]["errors"] == series["errors"]
    assert f"errors ({row.get('errorClass', 'unclassified')})" in captured.err
    assert re.search(r"\bregression\b", captured.err, re.IGNORECASE) is None


@pytest.mark.parametrize("mode", ["added", "changed-input", "repeated", "all-error"])
def test_case_errors_without_paired_verdicts(mode: str, tmp_path: Path) -> None:
    _, _, model = compare(tmp_path, ROWS[0], "case", mode)
    assert model["failureCategories"] == (
        ["errors-infrastructure", "coverage"] if mode == "all-error" else ["errors-infrastructure"]
    )
    output = render_comparison(model, "markdown")
    assert "infrastructure: HTTP 503" in output
    assert re.search(r"\bregression\b", output.replace(TINY_GATE_DIAGNOSTIC, ""), re.I) is None


@pytest.mark.parametrize("mode", ["added", "repeated"])
def test_check_errors_without_a_flip(mode: str, tmp_path: Path) -> None:
    _, _, model = compare(tmp_path, ROWS[2], "check", mode)
    assert model["failureCategories"] == ["errors-misuse"]


def test_markdown_keeps_only_paired_rates(tmp_path: Path) -> None:
    _, _, model = compare(tmp_path, ROWS[0], "case")
    markdown = render_comparison(model, "markdown")
    assert "Paired mean case trial pass rate" in markdown
    assert "(1 case, 3 trials)" in markdown
    assert "Descriptive pooled" not in markdown
    assert "Descriptive pooled" in render_comparison(model, "text")
    assert model["evals"][0]["rates"]["cases"]["base"] is not None
    assert model["evals"][0]["rates"]["trials"]["base"] is not None


def test_missing_base_does_not_waive_head_errors(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _, head, _ = compare(tmp_path, ROWS[0], "case")
    code = main(
        [
            "compare",
            str(tmp_path / "absent"),
            head,
            "--allow-missing-base",
            "--fail-on-regression",
            "--format",
            "markdown",
        ]
    )
    captured = capsys.readouterr()
    assert code == 1
    assert "errors (infrastructure)" in captured.out
    assert "infrastructure: HTTP 503" in captured.out
    assert "the head must still satisfy the gate" in captured.err
    assert "lets the command exit with code 0" not in captured.err
