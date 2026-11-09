"""Fake replies prove recipe wiring and calibration, not semantic judge accuracy."""

from __future__ import annotations

import asyncio
import json
import runpy
from collections import Counter
from dataclasses import asdict
from pathlib import Path
from typing import Any

import pytest

from trialkit.core import EvalCase, ScoreValue, TrialContext, scorer
from trialkit.judge import (
    LabeledOutput,
    ModelReply,
    ModelRequest,
    calibrate,
    from_function,
    rag_context_sufficiency_v1,
    rubric_v2,
    trajectory_judge,
    trajectory_v1,
)

ROOT = Path(__file__).resolve().parents[3]
EXAMPLE = runpy.run_path(str(ROOT / "examples/metric-recipes/calibrate.py"))
LOADED = EXAMPLE["read_fixtures"]()
FIXTURES = [item["fixture"] for item in LOADED]


def labeled(row: dict[str, Any]) -> LabeledOutput:
    case = row["evalCase"]
    return LabeledOutput(
        EvalCase(case["id"], case["input"], "PRIVATE REFERENCE MUST NOT BE SENT"),
        row["output"],
        row["label"],
        spans=row.get("spans"),
    )


def reply_for(*, label: bool | str) -> ModelReply:
    value = {"reason": "Recorded evidence.", "pass": label}
    if isinstance(label, str):
        value = {"reason": "Recorded evidence.", "label": label}
    return ModelReply(
        text="",
        model="fake-model-1",
        json=value,
        usage={"input_tokens": 3, "output_tokens": 2, "cost": 0.01},
    )


def opposite(*, label: bool | str) -> bool | str:
    return not label if isinstance(label, bool) else "insufficient"


def test_fixtures_have_original_mit_labels_rationales_and_balanced_splits() -> None:
    assert len(FIXTURES) == 7
    for fixture in FIXTURES:
        assert fixture["provenance"]["license"] == "MIT"
        assert "Original fictional" in fixture["provenance"]["source"]
        assert len(fixture["cases"]) == 12
        assert len({row["evalCase"]["id"] for row in fixture["cases"]}) == 12
        for split in ("development", "holdout"):
            rows = [row for row in fixture["cases"] if row["split"] == split]
            assert len(rows) == 6
            assert all(row["rationale"] for row in rows)
            counts = Counter(row["label"] for row in rows)
            expected = (
                {"sufficient": 2, "insufficient": 2, "conflicting": 2}
                if "choices" in fixture
                else {True: 3, False: 3}
            )
            assert counts == expected


@pytest.mark.parametrize("fixture", FIXTURES, ids=lambda row: row["id"])
def test_all_labels_selected_evidence_and_usage(fixture: dict[str, Any]) -> None:
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        row = fixture["cases"][len(requests)]
        requests.append(request)
        return reply_for(label=row["label"])

    judge = EXAMPLE["recipe_judge"](fixture, from_function("fake:judge", generate), {})
    report = asyncio.run(
        calibrate(judge, [labeled(row) for row in fixture["cases"]], concurrency=1)
    )
    assert judge.version == fixture["id"] + "@1"
    assert (report.n, report.agreement, report.kappa) == (12, 1, 1)
    assert report.disagreements == []
    assert report.errors == []
    assert (report.usage.input_tokens, report.usage.output_tokens) == (36, 24)
    assert report.usage.cost == pytest.approx(0.12)
    assert len(requests) == 12
    for request, row in zip(requests, fixture["cases"], strict=True):
        user = request.messages[1].content
        assert "PRIVATE REFERENCE MUST NOT BE SENT" not in user
        assert request.temperature is None
        if fixture["id"].startswith("agent-"):
            assert row["output"]["answer"] not in user
            for span in row["spans"]:
                assert f'"spanId":"{span["spanId"]}"' in user
            assert json.dumps(row["evalCase"]["input"], separators=(",", ":")) in user
        else:
            assert row["evalCase"]["input"]["question"] in user
        if fixture["id"] == "rag-context-sufficiency":
            assert row["output"]["sources"] in user
            assert row["output"]["answer"] not in user
            assert "<context>" not in user
        if fixture["id"] == "rag-faithfulness":
            assert row["output"]["sources"] in user
        if fixture["id"].startswith("conversation-"):
            for index, turn in enumerate(row["evalCase"]["input"]["history"], 1):
                assert f"T{index} ({turn['role']}): {turn['content']}" in user


@pytest.mark.parametrize("fixture", FIXTURES, ids=lambda row: row["id"])
def test_disagreements_are_separate_from_malformed_replies_and_model_errors(
    fixture: dict[str, Any],
) -> None:
    calls = 0

    def generate(_request: ModelRequest) -> ModelReply:
        nonlocal calls
        index = calls
        calls += 1
        row = fixture["cases"][index]
        if index == 2:
            raise RuntimeError("offline model exception")
        if index == 1:
            return ModelReply(
                text="",
                model="fake-model-1",
                json={"reason": "unreadable", "extra": True},
                usage={"input_tokens": 3, "output_tokens": 2, "cost": 0.01},
            )
        return reply_for(label=opposite(label=row["label"]) if index == 0 else row["label"])

    judge = EXAMPLE["recipe_judge"](fixture, from_function("fake:judge", generate), {})
    report = asyncio.run(
        calibrate(judge, [labeled(row) for row in fixture["cases"]], concurrency=1)
    )
    first = fixture["cases"][0]
    assert report.n == 10
    assert report.agreement == 0.9
    assert [asdict(item) for item in report.disagreements] == [
        {
            "case_id": first["evalCase"]["id"],
            "human": first["label"],
            "judge": opposite(label=first["label"]),
            "reason": "Recorded evidence.",
        }
    ]
    assert [item.case_id for item in report.errors] == [
        row["evalCase"]["id"] for row in fixture["cases"][1:3]
    ]
    assert "judge reply unreadable" in report.errors[0].message
    assert "judge model call failed: offline model exception" in report.errors[1].message
    assert (report.usage.input_tokens, report.usage.output_tokens) == (33, 22)
    assert sum(sum(row.values()) for row in report.confusion.values()) == 10


@pytest.mark.parametrize(
    "fixture",
    [row for row in FIXTURES if row["id"].startswith("agent-")],
    ids=lambda row: row["id"],
)
def test_missing_empty_and_invalid_spans_do_not_call_the_model(fixture: dict[str, Any]) -> None:
    first = fixture["cases"][0]
    calls: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        calls.append(request)
        return reply_for(label=True)

    for spans in (None, [], [first["spans"][0], first["spans"][0]]):
        calls.clear()
        row = {**first, "spans": spans}
        judge = EXAMPLE["recipe_judge"](fixture, from_function("fake:judge", generate), {})
        report = asyncio.run(calibrate(judge, [labeled(row)]))
        assert report.n == 0
        assert len(report.errors) == 1
        assert (
            "recorded spans are required" in report.errors[0].message
            or "spanId must be unique" in report.errors[0].message
        )
        assert report.disagreements == []
        assert calls == []


def test_spans_are_case_local_validated_snapshots_replayed_once_in_record_order() -> None:
    fixture = next(row for row in FIXTURES if row["id"] == "agent-task-completion")
    rows = fixture["cases"][:2]
    before = json.dumps(rows)
    seen: list[list[str]] = []

    @scorer(name="span-evidence", version="1")
    def judge(case: EvalCase[Any, Any], _output: Any, ctx: TrialContext) -> ScoreValue:
        expected = next(row["spans"] for row in rows if row["evalCase"]["id"] == case.id)
        assert list(ctx.spans) == expected
        seen.append([span["spanId"] for span in ctx.spans])
        with pytest.raises(TypeError):
            ctx.spans[0]["status"] = "error"
        return ScoreValue(1, passed=True)

    for _ in range(2):
        report = asyncio.run(calibrate(judge, [labeled(row) for row in rows], concurrency=1))
        assert report.errors == []
        assert report.n == 2
    assert seen == [["tool-1", "final"], ["final"], ["tool-1", "final"], ["final"]]
    assert json.dumps(rows) == before


def test_trajectory_template_validation_and_none_default() -> None:
    model = from_function("fake:judge", lambda _request: reply_for(label=True))
    with pytest.raises(TypeError, match='needs "verdict"'):
        trajectory_judge(
            model=model, rubric="Assess evidence.", template=rag_context_sufficiency_v1
        )
    with pytest.raises(TypeError, match="context option"):
        trajectory_judge(model=model, rubric="Assess evidence.", template=rubric_v2)
    assert trajectory_judge(model=model, rubric="Assess evidence.", template=None).version == (
        f"{trajectory_v1.id}@1"
    )


def test_person_run_example_has_complete_metadata_and_refuses_empty_calibration() -> None:
    labels = iter(
        row["label"]
        for fixture in FIXTURES
        for row in fixture["cases"]
        if row["split"] == "development"
    )
    model = from_function("fake:judge", lambda _request: reply_for(label=next(labels)))
    report = asyncio.run(EXAMPLE["calibrate_recipes"](LOADED, model, {}, "development"))
    assert report["complete"]
    assert len(report["reports"]) == 7
    assert all(item["n"] == 6 and not item["errors"] for item in report["reports"])
    assert all(
        item["promptHash"].startswith("sha256:") and item["fixtureRevision"] == "1"
        for item in report["recipes"]
    )
    assert EXAMPLE["snapshot_of"](LOADED, model, {"temperature": 0.2}) != EXAMPLE["snapshot_of"](
        LOADED, model, {}
    )
    with pytest.raises(ValueError, match="all seven"):
        asyncio.run(EXAMPLE["calibrate_recipes"]([], model, {}, "development"))


def test_incomplete_person_run_report_excludes_errors_from_agreement() -> None:
    model = from_function(
        "fake:judge",
        lambda _request: ModelReply(text="", model="fake", json={"reason": "bad", "pass": "yes"}),
    )
    report = asyncio.run(EXAMPLE["calibrate_recipes"](LOADED, model, {}, "holdout"))
    assert not report["complete"]
    assert all(item["n"] == 0 and len(item["errors"]) == 6 for item in report["reports"])
    assert all(not item["disagreements"] for item in report["reports"])
    json.dumps(EXAMPLE["_json_numbers"](report), allow_nan=False)


def test_holdout_requires_a_freeze_and_refuses_changed_measurements(tmp_path: Path) -> None:
    model = from_function("fake:judge", lambda _request: reply_for(label=True))
    snapshot = EXAMPLE["snapshot_of"](LOADED, model, {})
    file = tmp_path / "freeze.json"
    with pytest.raises(FileNotFoundError):
        EXAMPLE["freeze_snapshot"](snapshot, "holdout", file)
    EXAMPLE["freeze_snapshot"](snapshot, "development", file)
    EXAMPLE["freeze_snapshot"](snapshot, "holdout", file)
    changed = [
        {**snapshot, "model": "different:model"},
        {**snapshot, "settings": {"temperature": 0.2}},
        *(
            {
                **snapshot,
                "recipes": [
                    {**item, field: "changed"} if index == 0 else item
                    for index, item in enumerate(snapshot["recipes"])
                ],
            }
            for field in (
                "template",
                "templateHash",
                "promptHash",
                "fixtureHash",
                "fixtureRevision",
            )
        ),
    ]
    for item in changed:
        with pytest.raises(ValueError, match="do not tune on holdout"):
            EXAMPLE["freeze_snapshot"](item, "holdout", file)
