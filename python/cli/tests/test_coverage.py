"""Coverage contracts through the Python model, renderer and real command entry point."""

from __future__ import annotations

import json
from collections import Counter
from pathlib import Path
from typing import Any

import pytest

from evalmany.cli import main
from evalmany.cli._args import UsageError, parse
from evalmany.cli._history.read import read_history
from evalmany.cli._history.types import HistoryRun
from evalmany.cli._model.compare import compare_runs
from evalmany.cli._model.types import CompareOptions
from evalmany.cli._render.comparison import render_comparison

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
ROWS = json.loads((ROOT / "coverage.json").read_text(encoding="utf-8"))


def history(path: Path, records: list[dict[str, Any]]) -> str:
    common = {"schemaVersion": 1, "runId": path.stem, "time": "2026-11-01T10:00:00.000Z"}
    events: list[dict[str, Any]] = [
        {
            **common,
            "type": "RunStarted",
            "evalName": "coverage",
            "labels": {"model": "m"},
            "dataset": {"id": "cases", "hash": "sha256:" + "a" * 64, "size": len(records)},
            "policy": {"trials": 3, "verdict": "all", "earlyStop": False, "errorRetries": 0},
            "library": {"name": "evalmany-core", "version": "0.1.0"},
        }
    ]
    for record in records:
        events.extend(
            [
                {
                    **common,
                    "type": "CaseStarted",
                    "caseId": record["caseId"],
                    "tags": record["tags"],
                },
                {
                    **common,
                    "type": "CaseCompleted",
                    **{key: value for key, value in record.items() if key != "tags"},
                },
            ]
        )
    events.append(
        {
            **common,
            "type": "RunCompleted",
            "summary": {
                "ok": True,
                "durationMs": 0,
                "cases": dict(Counter(record["outcome"] for record in records)),
                "checks": {},
            },
        }
    )
    path.write_text("\n".join(json.dumps(event) for event in events) + "\n", encoding="utf-8")
    return str(path)


def cases(row: dict[str, Any]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    base = [
        {
            "caseId": f"c{i}",
            "tags": [],
            "outcome": "pass",
            "passes": 3,
            "failures": 0,
            "errors": 0,
            "inputHash": "sha256:" + "a" * 64,
        }
        for i in range(10)
    ]
    head = [
        {
            **record,
            **({"inputHash": "sha256:" + "b" * 64} if i < row["inputChanged"] else {}),
            **(
                {"outcome": "skip", "passes": 0}
                if row["inputChanged"] <= i < row["inputChanged"] + row["uncounted"]
                else {}
            ),
        }
        for i, record in enumerate(base[: 10 - row["removed"]])
    ]
    head.extend({**base[0], "caseId": f"added{i}"} for i in range(row["added"]))
    return base, head


@pytest.mark.parametrize("row", ROWS, ids=lambda row: row["name"])
def test_shared_coverage(
    row: dict[str, Any], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    before, after = cases(row)
    base = history(tmp_path / "base.jsonl", before)
    head = history(tmp_path / "head.jsonl", after)
    options = row["options"]
    result = compare_runs(
        read_history([base])["runs"],
        read_history([head])["runs"],
        CompareOptions(
            min_coverage=options.get("minCoverage", 0.8),
            allow_dataset_change=options.get("allowDatasetChange", False),
            gate_rate=options.get("gateRate", True),
        ),
    )
    assert result["coverage"] == row["coverage"]
    assert result["failed"] is row["failed"]
    assert [*result["evals"], *result["notCompared"]][0]["coverage"] == row["coverage"]
    flags: list[str] = []
    if "minCoverage" in options:
        flags.extend(["--min-coverage", str(options["minCoverage"])])
    if options.get("allowDatasetChange"):
        flags.append("--allow-dataset-change")
    if options.get("gateRate") is False:
        flags.append("--no-gate-rate")
    code = main(["compare", base, head, "--fail-on-regression", "--format", "json", *flags])
    output = capsys.readouterr()
    assert code == int(row["failed"]), output.err
    assert json.loads(output.out)["coverage"] == row["coverage"]
    for fmt in ("text", "markdown"):
        text = render_comparison(result, fmt)
        assert text.index("Total coverage:") < text.index("Runs are paired")
        assert f"{row['coverage']['compared']} of 10 baseline cases compared" in text
        assert ("dataset change accepted" in text) is row["coverage"]["accepted"]


@pytest.mark.parametrize("value", ["NaN", "Infinity", "0", "-0.1", "1.01", "", "wrong"])
def test_minimum_coverage_flag_names_option_and_value(value: str) -> None:
    with pytest.raises(UsageError) as raised:
        parse(["compare", "base", "head", f"--min-coverage={value}"])
    assert "--min-coverage" in str(raised.value)
    assert json.dumps(value) in str(raised.value)


@pytest.mark.parametrize("value", [float("nan"), float("inf"), 0, -1, 1.1, True])
def test_minimum_coverage_model_validation(value: float) -> None:
    with pytest.raises(ValueError, match=r"min_coverage.*got"):
        CompareOptions(min_coverage=value)


def test_default_floor_does_not_fail_initial_comparison_with_explicitly_missing_base(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    before, _ = cases(ROWS[0])
    head = history(tmp_path / "initial-head.jsonl", before[:1])
    code = main(
        [
            "compare",
            str(tmp_path / "missing-initial-base"),
            head,
            "--allow-missing-base",
            "--fail-on-regression",
            "--format",
            "json",
        ]
    )
    output = capsys.readouterr()
    assert code == 0, output.err
    result = json.loads(output.out)
    assert result["gate"]["minCoverage"] == 0.8
    assert result["coverage"] == {
        "baseline": 0,
        "compared": 0,
        "inputChanged": 0,
        "removed": 0,
        "added": 1,
        "uncounted": 0,
        "ratio": None,
        "accepted": False,
    }
    assert result["failed"] is False


def test_large_series_cannot_hide_low_coverage_and_acceptance_cannot_waive_partial_head(
    tmp_path: Path,
) -> None:
    row = next(row for row in ROWS if row["name"] == "accept removed dataset")
    before, after = cases(row)
    base = read_history([history(tmp_path / "base.jsonl", before)])["runs"][0]
    head = read_history([history(tmp_path / "head.jsonl", after)])["runs"][0]
    large: HistoryRun = {
        **base,
        "evalName": "large",
        "cases": [{**base["cases"][0], "caseId": str(i)} for i in range(100)],
    }
    result = compare_runs([base, large], [head, {**large, "runId": "large-head"}])
    assert result["coverage"]["ratio"] is not None
    assert result["coverage"]["ratio"] > 0.8
    assert result["failed"]
    partial = compare_runs(
        [base], [{**head, "dataset": base["dataset"]}], CompareOptions(allow_dataset_change=True)
    )
    assert partial["evals"][0]["coverage"]["accepted"]
    regression = partial["evals"][0]["failure"]
    assert regression is not None
    assert regression["partial"] == {"ran": 7, "size": 10}


def test_total_is_not_accepted_while_another_series_fails_coverage(tmp_path: Path) -> None:
    def series(name: str, row_name: str) -> tuple[HistoryRun, HistoryRun]:
        before, after = cases(next(row for row in ROWS if row["name"] == row_name))
        base = read_history([history(tmp_path / f"{name}-base.jsonl", before)])["runs"][0]
        head = read_history([history(tmp_path / f"{name}-head.jsonl", after)])["runs"][0]
        return {**base, "evalName": name}, {**head, "evalName": name}

    accepted_base, accepted_head = series("accepted", "accept removed dataset")
    lost_base, lost_head = series("lost", "acceptance never waives lost verdicts")
    result = compare_runs(
        [accepted_base, lost_base],
        [accepted_head, lost_head],
        CompareOptions(allow_dataset_change=True),
    )
    assert sorted(e["coverage"]["accepted"] for e in result["evals"]) == [False, True]
    assert result["coverage"]["accepted"] is False
    assert result["failed"]
