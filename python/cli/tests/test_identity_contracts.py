"""Series identity, config fields and judge source through actual histories."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from evalmany.cli import main
from evalmany.cli._history.read import read_history
from evalmany.cli._model.compare import compare_runs
from evalmany.cli._model.config import config_selectors, matches_config
from evalmany.cli._model.summary import summarize_history
from evalmany.cli._model.types import CompareOptions, SummaryOptions

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
FIELD_SELECTORS = json.loads((ROOT / "config-field-selectors.json").read_bytes())
SOURCE = [
    json.loads(line)
    for line in (ROOT / "histories/gate/base.jsonl").read_text(encoding="utf-8").splitlines()
    if json.loads(line)["runId"] == "a-base"
]


def _history(path: Path, side: str, variants: list[dict[str, Any]]) -> str:
    result: list[dict[str, Any]] = []
    for index, variant in enumerate(variants):
        run_id = f"{side}-{index}"
        for source in SOURCE:
            event = {**source, "runId": run_id}
            if event["type"] == "RunStarted":
                event.update(variant)
            result.append(event)
    path.write_text("\n".join(json.dumps(event) for event in result) + "\n", encoding="utf-8")
    return str(path)


def _runs(path: str) -> list[Any]:
    history = read_history([path])
    assert history["warnings"] == []
    return history["runs"]


def test_config_typed_values_create_distinct_series_in_report_and_compare(tmp_path: Path) -> None:
    variants: list[dict[str, Any]] = [
        {"config": {"x": 1}},
        {"config": {"x": "1"}},
        {"config": {"x": None}},
        {"config": {"x": "null"}},
        {"config": {"other": True}},
        {"config": {"x": "-"}},
    ]
    base = _runs(_history(tmp_path / "base.jsonl", "base", variants))
    head = _runs(_history(tmp_path / "head.jsonl", "head", variants))
    summary = summarize_history(base, SummaryOptions(by=["config.x"]))
    names = {series["name"]: series["runs"][0]["runId"] for series in summary["evals"][0]["series"]}
    assert names == {
        "1": "base-0",
        '"1"': "base-1",
        "null": "base-2",
        '"null"': "base-3",
        "-": "base-4",
        '"-"': "base-5",
    }
    compared = compare_runs(base, head, CompareOptions(by=["config.x"]))
    assert {series["key"][0] for series in compared["evals"]} == set(names)
    assert len(compared["evals"]) == 6
    assert compared["notCompared"] == []


@pytest.mark.parametrize(("selector", "selected"), FIELD_SELECTORS["selected"])
def test_compare_selects_config_fields(
    selector: str, selected: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    values = FIELD_SELECTORS["values"]
    reference = _history(tmp_path / "reference.jsonl", "reference", [{}])
    history = _history(
        tmp_path / "values.jsonl", "values", [{"config": {"x": value}} for value in values.values()]
    )
    expected = f"values-{list(values).index(selected)}"
    for side, paths in [("base", [history, reference]), ("head", [reference, history])]:
        assert (
            main(["compare", *paths, "--by=", f"--{side}-config", selector, "--format=json"]) == 0
        )
        series = json.loads(capsys.readouterr().out)["evals"][0]
        assert series[side]["runId"] == expected
        assert series[side]["runs"] == 1


def test_compare_rejects_a_config_selector_with_a_lone_surrogate(
    capsys: pytest.CaptureFixture[str],
) -> None:
    selector = FIELD_SELECTORS["invalid"]
    assert main(["compare", "base", "head", "--base-config", selector]) == 2
    assert f"--base-config {selector}: the value is JSON that no config can hold" in (
        capsys.readouterr().err
    )


def test_absent_empty_and_dash_labels_do_not_merge(tmp_path: Path) -> None:
    variants: list[dict[str, Any]] = [
        {"labels": {}},
        {"labels": {"model": "-"}},
        {"labels": {"model": ""}},
        {"labels": {"model": "m"}},
    ]
    runs = _runs(_history(tmp_path / "labels.jsonl", "base", variants))
    summary = summarize_history(runs, SummaryOptions(by=["model"]))
    assert {series["name"] for series in summary["evals"][0]["series"]} == {"-", '"-"', '""', "m"}
    head = _runs(_history(tmp_path / "head.jsonl", "head", variants))
    assert len(compare_runs(runs, head, CompareOptions(by=["model"]))["evals"]) == 4


def test_config_hashes_with_equal_short_prefix_stay_distinct(tmp_path: Path) -> None:
    a = "sha256:0123456789ab" + "c" * 52
    b = "sha256:0123456789ab" + "d" * 52
    variants = [{"config": {"n": 1}, "configHash": a}, {"config": {"n": 2}, "configHash": b}]
    base = _runs(_history(tmp_path / "base.jsonl", "base", variants))
    head = _runs(_history(tmp_path / "head.jsonl", "head", variants))
    summary = summarize_history(base, SummaryOptions(by=["config"]))
    assert {series["name"] for series in summary["evals"][0]["series"]} == {a, b}
    assert {
        series["key"][0]
        for series in compare_runs(base, head, CompareOptions(by=["config"]))["evals"]
    } == {a, b}


def test_config_field_paths_do_not_traverse_arrays_and_differences_keep_types(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    before = {"config": {"stop": ["end"], "null": None, "one": 1, "removed": "-"}}
    after = {"config": {"stop": ["end"], "null": "null", "one": "1", "added": None}}
    base_path = _history(tmp_path / "base.jsonl", "base", [before])
    head_path = _history(tmp_path / "head.jsonl", "head", [after])
    base, head = _runs(base_path), _runs(head_path)
    for path in ("config.stop.0", "config.stop.length"):
        summary = summarize_history(base, SummaryOptions(by=[path]))
        assert summary["evals"][0]["series"][0]["name"] == "-"
    selector = config_selectors("--base-config", ["stop.0=end"])[0]
    assert matches_config(base[0], selector) is False
    assert main(["compare", base_path, head_path, "--base-config=stop.0=end"]) == 1
    assert "no run" in capsys.readouterr().err
    differences = compare_runs(base, head)["evals"][0]["differences"]
    fields = {
        item["name"]: (item["base"], item["head"])
        for item in differences
        if item["kind"] == "config"
    }
    assert fields == {
        "null": ("null", '"null"'),
        "one": ("1", '"1"'),
        "added": ("-", "null"),
        "removed": ('"-"', "-"),
    }


def _judged(path: Path, run_id: str, source: str | None) -> str:
    judge: dict[str, str] = {
        "model": "fake:judge",
        "template": "faithfulness@1",
        "promptHash": "sha256:" + "a" * 64,
        "settingsHash": "sha256:" + "b" * 64,
    }
    if source is not None:
        judge["promptSource"] = source
    events = [{**event, "runId": run_id} for event in SOURCE]
    common = {"schemaVersion": 1, "runId": run_id, "time": "2026-11-01T10:00:01Z"}
    trial = {
        **common,
        "type": "TrialCompleted",
        "caseId": "a",
        "trial": 1,
        "outcome": "pass",
        "durationMs": 1,
        "scores": [
            {
                "name": "faithfulness",
                "version": "faithfulness@1",
                "value": 1,
                "pass": True,
                "data": {"judge": judge},
            }
        ],
    }
    events.insert(2, trial)
    path.write_text("\n".join(json.dumps(event) for event in events) + "\n", encoding="utf-8")
    return str(path)


@pytest.mark.parametrize("old_source", [None, "built-in"])
def test_judge_prompt_source_changes_even_with_the_same_hash(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], old_source: str | None
) -> None:
    base = _judged(tmp_path / "base.jsonl", "base", old_source)
    same = _judged(tmp_path / "same.jsonl", "same", "built-in")
    override = _judged(tmp_path / "override.jsonl", "override", "override")
    assert compare_runs(_runs(base), _runs(same))["evals"][0]["differences"] == []
    differences = compare_runs(_runs(base), _runs(override))["evals"][0]["differences"]
    assert differences == [
        {
            "kind": "judge",
            "name": "faithfulness prompt source",
            "base": "built-in",
            "head": "override",
        }
    ]
    assert main(["compare", base, override, "--by="]) == 0
    assert "judge faithfulness prompt source: built-in → override" in capsys.readouterr().out
