"""Compare sampled runs (`spec/cli.md#compare-sampled-runs`) through the model, the renderer and
the real command, on the shared cases in `spec/fixtures/cli/sampling.json`."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import pytest

from trialkit.cli import main, read_comparison_history
from trialkit.cli._history.read import read_history
from trialkit.cli._history.sample import InvalidSample
from trialkit.cli._model.compare import compare_runs
from trialkit.cli._render.comparison import render_comparison

ROOT = Path(__file__).resolve().parents[3]
FIXTURE = json.loads((ROOT / "spec/fixtures/cli/sampling.json").read_text(encoding="utf-8"))
DATASET: list[dict[str, Any]] = FIXTURE["dataset"]
CASES: list[dict[str, Any]] = FIXTURE["cases"]
DUPLICATE_CASES: list[dict[str, Any]] = FIXTURE["duplicateCases"]
INVALID_NEWEST: list[dict[str, Any]] = FIXTURE["invalidNewest"]
INVALID_RESULTS: list[dict[str, Any]] = FIXTURE["invalidResults"]
TOTAL = len(DATASET)
# A recorded `"sample": null`: present, so not the same as a run without a sample.
JSON_NULL = object()


def history(
    row: dict[str, Any], side: str, metadata: object = None, *, newest: bool = False
) -> str:
    """The JSON Lines of one run of a fixture row, as `sampling.test.ts` writes them."""
    is_base = side == "base"
    rule = row.get("baseSample" if is_base else "headSample")
    ids = row.get("baseIds" if is_base else "headIds") or (rule or {}).get("ids")
    time = "2026-01-01T00:00:00Z" if is_base else f"2026-01-0{3 if newest else 2}T00:00:00Z"
    total = row.get("datasetSize", TOTAL)
    sample = metadata if metadata is not None else rule and {**rule, "total": total}
    started: dict[str, Any] = {
        "library": {"name": "trialkit-fixture", "version": "1"},
        "type": "RunStarted",
        "evalName": "sample",
        "dataset": {
            "id": "sample",
            "hash": side if "datasetSize" in row else "same",
            "size": row.get("newestDatasetSize", total) if newest else total,
        },
        "policy": {"trials": 1, "verdict": "all", "earlyStop": False, "errorRetries": 0},
        "labels": {},
    }
    if metadata is JSON_NULL:
        started["sample"] = None
    elif sample:
        started["sample"] = sample
    events = [started, *_case_events(row, side, ids, rule is not None)]
    ok = is_base or ("headFail" not in row and "headError" not in row)
    events.append({"type": "RunCompleted", "summary": {"ok": ok}})
    run_id = f"{side}-newest" if newest else side
    return "\n".join(
        json.dumps({**event, "runId": run_id, "time": time, "schemaVersion": 1}) for event in events
    )


def _case_events(
    row: dict[str, Any],
    side: str,
    ids: list[str] | None,
    sampled: bool,  # noqa: FBT001
) -> list[dict[str, Any]]:
    is_base = side == "base"
    outcomes = dict.fromkeys(
        row.get("baseSkip" if is_base else "headFail", []), "skip" if is_base else "fail"
    )
    if not is_base:
        outcomes.update(dict.fromkeys(row.get("headSkip", []), "skip"))
        if "headError" in row:
            outcomes[row["headError"]] = "error"
    metrics = row.get("baseMetrics" if is_base else "headMetrics", {})
    events: list[dict[str, Any]] = []
    for entry in DATASET:
        if ids is not None and entry["id"] not in ids:
            continue
        tags = entry["tags"] if is_base else row.get("headTags", {}).get(entry["id"], entry["tags"])
        changed = not is_base and row.get("headInputChanged") == entry["id"]
        events.extend(
            _case(
                entry["id"],
                tags,
                outcomes.get(entry["id"], "pass"),
                "changed" if changed else "same",
                sampled=sampled,
                metric=metrics.get(entry["id"]),
            )
        )
    return events


def _case(  # noqa: PLR0913
    case_id: str,
    tags: list[str],
    outcome: str,
    input_hash: str,
    *,
    sampled: bool,
    metric: float | None,
) -> list[dict[str, Any]]:
    completed: dict[str, Any] = {
        "type": "CaseCompleted",
        "caseId": case_id,
        "outcome": outcome,
        "passes": int(outcome == "pass"),
        "failures": int(outcome == "fail"),
        "errors": int(outcome == "error"),
        "inputHash": input_hash,
    }
    if outcome == "skip":
        return [{**completed, **({"tags": tags} if sampled and tags else {})}]
    events: list[dict[str, Any]] = [{"type": "CaseStarted", "caseId": case_id, "tags": tags}]
    if metric is not None:
        events.append(
            {
                "type": "TrialCompleted",
                "caseId": case_id,
                "trial": 1,
                "outcome": "pass",
                "durationMs": 1,
                "scores": [],
                "metrics": {"m": metric},
            }
        )
    return [*events, completed]


def with_second_series(text: str, side: str) -> str:
    other = [
        json.dumps({**json.loads(line), "evalName": "other", "runId": f"{side}-other"})
        for line in history({"name": "other"}, side).split("\n")
    ]
    return text + "\n" + "\n".join(other)


def guide_arguments(base: str, head: str) -> list[str]:
    guide = (ROOT / "docs/guide.md").read_text(encoding="utf-8")
    section = guide.split("### Sample cases on pull requests\n")[1].split("\n### ")[0]
    found = re.search(r"^npx trialkit compare main-results pr-results (.+)$", section, re.MULTILINE)
    assert found, "the sampling guide must include the PR gate command"
    return ["compare", base, head, *found[1].split(" "), "--format", "json"]


def compare(
    row: dict[str, Any],
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    format: str = "json",
    metadata: object = None,
) -> tuple[int, str, str]:
    base, head = tmp_path / "base.jsonl", tmp_path / "head.jsonl"
    before, after = history(row, "base"), history(row, "head")
    base_text = before
    if row.get("otherSeries"):
        base_text = with_second_series("" if row.get("absentBase") else before, "base")
    base.write_text(base_text, encoding="utf-8")
    head_text = after
    if metadata is not None:
        head_text += "\n" + history(row, "head", metadata, newest=True)
    elif row.get("otherSeries"):
        head_text = with_second_series(after, "head")
    head.write_text(head_text, encoding="utf-8")
    arguments = (
        guide_arguments(str(base), str(head))
        if row.get("guide")
        else ["compare", str(base), str(head), "--format", format, "--fail-on-regression"]
    )
    capsys.readouterr()
    code = main(arguments)
    output = capsys.readouterr()
    return code, output.out, output.err


@pytest.mark.parametrize("row", CASES, ids=lambda row: row["name"])
def test_shared_sampling_cases(
    row: dict[str, Any], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    code, out, err = compare(row, tmp_path, capsys)
    if "error" in row:
        assert code == 2, err
        assert row["error"] in err
        assert out == ""
        return
    assert code == (1 if row["failed"] else 0), err
    result = json.loads(out)
    assert result["failed"] is row["failed"]
    series = next(
        item for item in [*result["evals"], *result["notCompared"]] if item["name"] == "sample"
    )
    assert series["coverage"]["baseline"] == row["baseline"]
    assert series["coverage"]["compared"] == row["compared"]
    for counter, expected in row.get("coverageChanges", {}).items():
        assert series["coverage"][counter] == expected
    if row.get("checkWithoutSample"):
        full = {key: value for key, value in row.items() if key != "baseSample"}
        control_code, control_out, _ = compare(full, tmp_path, capsys)
        assert control_code == code
        assert json.loads(control_out)["coverage"] == result["coverage"]
    if "metrics" in row:
        assert series["metrics"] == row["metrics"]
    if row.get("guide"):
        assert series["failure"]["cases"] == row["headFail"]
    if "removed" in row:
        assert series["failure"]["removed"] == row["removed"]
    if row.get("absentBase"):
        assert series["base"] == "none"
        assert series["head"] == "completed"
        assert series["coverage"]["ratio"] is None
        assert series["sample"] == {**row["headSample"], "total": TOTAL}
        _, text, _ = compare(row, tmp_path, capsys, "text")
        assert 'sample of 2 of 6 cases (seed "pr"); 0 compared' in text


@pytest.mark.parametrize("format", ["text", "markdown"])
def test_the_report_names_the_sample_and_the_compared_count(
    format: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _, out, _ = compare(CASES[0], tmp_path, capsys, format)

    assert 'sample of 2 of 6 cases (seed "pr"); 2 compared' in out


def test_the_json_records_the_rule_and_the_size_of_the_sample(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _, out, _ = compare(CASES[0], tmp_path, capsys)

    assert json.loads(out)["evals"][0]["sample"] == {
        "cases": 2,
        "seed": "pr",
        "total": 6,
        "ids": ["a", "d"],
    }


def pair(row: dict[str, Any], tmp_path: Path) -> tuple[Any, Any]:
    base, head = tmp_path / "base.jsonl", tmp_path / "head.jsonl"
    base.write_text(history(row, "base"), encoding="utf-8")
    head.write_text(history(row, "head"), encoding="utf-8")
    base_run, head_run = read_history([str(base), str(head)])["runs"]
    return base_run, head_run


@pytest.mark.parametrize(
    "metadata",
    [
        {"cases": 2, "seed": "pr", "ids": ["a"], "total": 6},
        {"cases": 2, "seed": "pr", "ids": ["a", "a"], "total": 6},
        {"cases": 2, "seed": "pr", "ids": ["a", ""], "total": 6},
        {"cases": 2, "seed": "", "ids": ["a", "c"], "total": 6},
        {"cases": 2, "seed": "pr", "ids": ["a", "c"], "total": 5},
        {"cases": 2**53, "seed": "pr", "ids": ["a", "b", "c", "d", "e", "f"], "total": 6},
        {"cases": 2, "seed": "\ud800", "ids": ["a", "c"], "total": 6},
        JSON_NULL,
    ],
    ids=lambda metadata: "null" if metadata is JSON_NULL else repr(metadata),
)
def test_a_malformed_sample_is_refused_instead_of_using_an_older_run_of_the_file(
    metadata: object, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    row = {"name": "invalid sample"}

    code, out, err = compare(row, tmp_path, capsys, "json", metadata)

    assert code == 1, err
    assert out == ""
    assert "RunStarted: invalid sample" in err
    assert "head-newest" in err
    base_run, head_run = pair(row, tmp_path)
    recorded = None if metadata is JSON_NULL else metadata
    invalid: Any = [{**head_run, "sample": recorded}]
    with pytest.raises(InvalidSample, match="invalid sample.*head"):  # noqa: RUF043
        compare_runs([base_run], invalid)


def test_a_report_keeps_the_readable_run_beside_an_unreadable_sampled_run_of_the_file(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = tmp_path / "runs.jsonl"
    row = {"name": "report"}
    path.write_text(
        f"{history(row, 'head')}\n{history(row, 'head', {'ids': []}, newest=True)}",
        encoding="utf-8",
    )

    code = main(["report", str(path), "--format", "json", "--out", "-"])
    output = capsys.readouterr()

    assert code == 0, output.err
    assert re.search(r"RunStarted: invalid sample.*head-newest", output.err)
    runs = json.loads(output.out)["evals"][0]["series"][0]["runs"]
    assert [run["runId"] for run in runs] == ["head"]


@pytest.mark.parametrize("fixture", INVALID_NEWEST, ids=lambda row: row["name"])
def test_strict_comparison_does_not_fall_back_to_an_older_run(
    fixture: dict[str, Any], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    row = {"name": fixture["name"], "newestDatasetSize": fixture["datasetSize"]}
    code, out, err = compare(row, tmp_path, capsys, "json", fixture["sample"])
    message = 'RunStarted: invalid sample in run "head-newest"'

    assert code == 1, err
    assert out == ""
    assert message in err
    paths = [str(tmp_path / "head.jsonl")]
    with pytest.raises(ValueError, match=message):
        read_comparison_history(paths)
    result = read_history(paths)
    assert [run["runId"] for run in result["runs"]] == ["head"]
    assert message in "\n".join(result["warnings"])


@pytest.mark.parametrize("row", DUPLICATE_CASES, ids=lambda row: row["name"])
def test_a_duplicate_cannot_replace_a_missing_selected_result(
    row: dict[str, Any], tmp_path: Path
) -> None:
    base, head = pair(row, tmp_path)
    run = head if row["duplicateSide"] == "head" else base
    run["cases"].append(run["cases"][0])

    with pytest.raises(ValueError, match="duplicate case result"):
        compare_runs([base], [head])
    with pytest.raises(ValueError, match="duplicate case result"):
        compare_runs([], [run])


@pytest.mark.parametrize("row", INVALID_RESULTS, ids=lambda row: row["name"])
def test_malformed_case_evidence_is_refused(
    row: dict[str, Any], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    before, after = tmp_path / "base.jsonl", tmp_path / "head.jsonl"
    before.write_text(history(row, "base"), encoding="utf-8")
    older = history({**row, "headIds": row["headSample"]["ids"]}, "head")
    latest = history(row, "head", newest=True)
    after.write_text(
        f"{older}\n{_with_case_error(latest, row.get('repeatCase'))}", encoding="utf-8"
    )

    args = ["compare", str(before), str(after), "--by=", "--fail-on-regression", "--format", "json"]
    assert main(args) == 1
    output = capsys.readouterr()
    assert row["message"] in output.err
    assert "head-newest" in output.err
    assert output.out == ""
    with pytest.raises(ValueError, match=re.escape(row["message"])):
        read_comparison_history([str(after)])
    report = read_history([str(after)])
    assert [run["runId"] for run in report["runs"]] == ["head"]
    assert row["message"] in "\n".join(report["warnings"])
    if "repeatCase" not in row:
        (base,) = read_history([str(before)])["runs"]
        (head,) = report["runs"]
        head["cases"].insert(0, base["cases"][0])
        with pytest.raises(ValueError, match=re.escape(row["message"])):
            compare_runs([base], [head])


def _with_case_error(text: str, case_id: str | None) -> str:
    if case_id is None:
        return text
    lines = text.splitlines()
    for index, line in enumerate(lines):
        event = json.loads(line)
        if event["type"] == "CaseCompleted" and event["caseId"] == case_id:
            lines.insert(index, json.dumps({**event, "outcome": "error", "passes": 0, "errors": 1}))
            return "\n".join(lines)
    raise AssertionError(f"no case result for {case_id}")


def test_scoped_metric_deltas_survive_a_round_trip_through_json(tmp_path: Path) -> None:
    row = {
        "name": "cached metrics",
        "headSample": {"cases": 1, "seed": "pr", "ids": ["a"]},
        "baseMetrics": {"a": 1, "b": 100},
        "headMetrics": {"a": 2},
    }
    base, head = pair(row, tmp_path)
    expected = {"m": {"base": 1, "head": 2, "change": 1}}

    assert compare_runs([base], [head])["evals"][0]["metrics"] == expected
    stored_base, stored_head = json.loads(json.dumps([base, head]))
    assert compare_runs([stored_base], [stored_head])["evals"][0]["metrics"] == expected


def test_supplied_metric_case_ids_scope_the_means_and_a_metric_without_ids_is_named(
    tmp_path: Path,
) -> None:
    row = {"name": "supplied metrics", "headSample": {"cases": 1, "seed": "pr", "ids": ["a"]}}
    base, head = pair(row, tmp_path)

    before: Any = [
        {**base, "metrics": {"m": [100, 1], "unknown": [10]}, "metricCaseIds": {"m": ["b", "a"]}}
    ]
    after: Any = [{**head, "metrics": {"m": [2]}, "metricCaseIds": {"m": ["a"]}}]
    result = compare_runs(before, after)

    assert result["evals"][0]["metrics"] == {"m": {"base": 1, "head": 2, "change": 1}}
    assert result["evals"][0]["unattributedMetrics"] == {"base": ["unknown"], "head": []}
    assert 'base trial metrics without case IDs: "unknown"' in render_comparison(result)
