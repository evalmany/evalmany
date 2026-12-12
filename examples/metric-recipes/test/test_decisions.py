"""Decision calibration end to end, with fake clients only and no network."""

from __future__ import annotations

import asyncio
import copy
import json
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
from calibrate import calibrate_recipes, freeze_snapshot, snapshot_of
from recipes import Run, check_decision_fixture, read_fixtures

from trialkit.core import DecisionReply, TokenUsage, from_decision_function

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "examples/metric-recipes/calibrate.py"
LOADED = read_fixtures()


def fixtures_at(directory: Path) -> Path:
    folder = directory / "fixtures"
    folder.mkdir()
    for recipe_id in ("faithfulness", "context-sufficiency"):
        original = next(item["fixture"] for item in LOADED if item["fixture"]["id"] == recipe_id)
        fixture = {**original, "real": True, "cases": []}
        for split in ("development", "holdout"):
            rows = [row for row in original["cases"] if row["split"] == split]
            for index in range(20):
                row = copy.deepcopy(rows[index % len(rows)])
                row["evalCase"]["id"] = f"{recipe_id}-{split}-{index}"
                row["evalCase"]["metadata"] = {
                    "dataset": "fake",
                    "revision": "1",
                    "license": "MIT",
                    "attribution": "test",
                    "group": row["evalCase"]["id"],
                    "mapping": "test@1",
                }
                fixture["cases"].append(row)
        (folder / f"{recipe_id}.v1.json").write_bytes((json.dumps(fixture) + "\n").encode())
    return folder


def module_at(directory: Path, *, cost: bool = True) -> Path:
    path = directory / "decision.py"
    path.write_text(
        f"""
import json
from pathlib import Path
from trialkit.core import DecisionReply, TokenUsage

settings = {{}}
class FakeDecision:
    id = "fake:decision"
    async def decide(self, request):
        directory = Path(__file__).parent
        if not (directory / "freeze.json").exists():
            raise RuntimeError("freeze first")
        if not any((directory / name).exists() and (directory / name).read_text() == ""
                   for name in ("dev.json", "holdout.json")):
            raise RuntimeError("reserve report first")
        with (directory / "calls.jsonl").open("a", encoding="utf-8") as stream:
            wire = {{"state": request.state, "questions": request.questions}}
            stream.write(json.dumps(wire) + "\\n")
        answers = []
        for q in request.questions:
            if q["kind"] == "yesNo":
                answers.append({{"kind": q["kind"], "name": q["name"],
                                "probability": 0.75 if q["name"] == "q1" else 0.65}})
            elif q["kind"] == "score":
                answers.append({{"kind": q["kind"], "name": q["name"], "confidence": 0.6,
                    "probabilities": [
                        0.75 if i == len(q["levels"]) - 1 else 0.25 / (len(q["levels"]) - 1)
                        for i in range(len(q["levels"]))]}})
            else:
                answers.append({{"kind": q["kind"], "name": q["name"], "confidence": 0.6,
                    "probabilities": {{label: 0.75 if i == 1 else 0.25 / (len(q["options"]) - 1)
                                      for i, label in enumerate(q["options"])}}}})
        return DecisionReply("decision-snapshot", answers,
            usage=TokenUsage(input_tokens=10, output_tokens=2, reasoning_tokens=1,
                             {"cost=0.001" if cost else ""}))
decisions = FakeDecision()
""",
        encoding="utf-8",
    )
    return path


def run_at(
    directory: Path,
    module: Path,
    *,
    mode: str = "development",
    report: str = "dev.json",
    fixtures: Path | None = None,
) -> subprocess.CompletedProcess[str]:
    args = [
        sys.executable,
        str(SCRIPT),
        str(module),
        mode,
        str(directory / "freeze.json"),
        str(directory / report),
        "--concurrency",
        "3",
    ]
    if fixtures is not None:
        args.extend(("--fixtures", str(fixtures)))
    return subprocess.run(args, cwd=ROOT, capture_output=True, text=True, check=False, timeout=120)


def calls_at(directory: Path) -> list[Any]:
    path = directory / "calls.jsonl"
    return (
        [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
        if path.exists()
        else []
    )


def test_development_and_holdout_keep_identity_probabilities_confidence_labels_and_usage(
    tmp_path: Path,
) -> None:
    fixtures = fixtures_at(tmp_path)
    module = module_at(tmp_path)
    development = run_at(tmp_path, module, fixtures=fixtures)
    assert development.returncode == 0, development.stderr
    freeze = json.loads((tmp_path / "freeze.json").read_text(encoding="utf-8"))
    assert freeze["decisions"] == "fake:decision"
    assert "model" not in freeze
    for row in freeze["recipes"]:
        assert row["decisionSetVersion"] == "1"
        assert row["replyModels"] == ["decision-snapshot"]
        for field in ("decisionSetHash", "questionsHash", "requestsHash"):
            assert row[field].startswith("sha256:")
            assert len(row[field]) == 71
    # A missing price must not become zero or an estimate from a model price table.
    module_at(tmp_path, cost=False)
    holdout = run_at(tmp_path, module, mode="holdout", report="holdout.json", fixtures=fixtures)
    assert holdout.returncode == 0, holdout.stderr
    for name, priced in (("dev.json", True), ("holdout.json", False)):
        report = json.loads((tmp_path / name).read_text(encoding="utf-8"))
        assert report["complete"] is True
        assert report["decisions"] == "fake:decision"
        assert [row["id"] for row in report["reports"]] == ["faithfulness", "context-sufficiency"]
        for row in report["reports"]:
            assert row["n"] == 20
            assert row["errors"] == []
            assert row["replyModels"] == ["decision-snapshot"]
            assert row["judge"]["model"] == "fake:decision"
            assert row["judge"]["replyModel"] == "decision-snapshot"
            frozen = next(item for item in freeze["recipes"] if item["id"] == row["id"])
            assert row["judge"]["questionsHash"] == frozen["questionsHash"]
            assert [item["caseId"] for item in row["decisionResults"]] == [
                item["caseId"] for item in row["results"]
            ]
            for item in row["decisionResults"]:
                assert item["questions"][0]["probabilities"] == (
                    {"yes": 0.75, "no": 0.25}
                    if row["id"] == "faithfulness"
                    else {"conflicting": 0.125, "insufficient": 0.75, "sufficient": 0.125}
                )
                assert item["confidence"] == min(q["confidence"] for q in item["questions"])
            assert all(
                item["judgeLabel"] == (True if row["id"] == "faithfulness" else "insufficient")
                for item in row["results"]
            )
            assert row["kappa"] == 0
            assert row["usage"]["inputTokens"] == 200
            assert row["usage"]["outputTokens"] == 40
            assert row["usage"]["reasoningTokens"] == 20
            if priced:
                assert row["usage"]["cost"] == pytest.approx(0.02)
            else:
                assert "cost" not in row["usage"]
    calls = calls_at(tmp_path)
    assert len(calls) == 80
    assert isinstance(calls[0]["state"]["request"], str)
    assert isinstance(calls[0]["state"]["sources"], list)
    assert isinstance(calls[0]["state"]["answer"], str)
    assert all(
        "expected" not in request["state"] and "label" not in request["state"] for request in calls
    )
    assert "TPR" in holdout.stdout
    assert "cost n/a" in holdout.stdout


@pytest.mark.parametrize(
    "field", ["decisionSetVersion", "decisionSetHash", "questionsHash", "decisions"]
)
def test_a_changed_frozen_identity_is_refused_before_reservation_or_calls(
    tmp_path: Path, field: str
) -> None:
    fixtures = fixtures_at(tmp_path)
    module = module_at(tmp_path)
    development = run_at(tmp_path, module, fixtures=fixtures)
    assert development.returncode == 0, development.stderr
    path = tmp_path / "freeze.json"
    frozen = json.loads(path.read_text(encoding="utf-8"))
    if field == "decisions":
        frozen["decisions"] = "another:client"
    else:
        frozen["recipes"][0][field] = "changed"
    path.write_text(json.dumps(frozen), encoding="utf-8")
    refused = run_at(tmp_path, module, mode="holdout", report="holdout.json", fixtures=fixtures)
    assert refused.returncode != 0
    assert "do not tune on holdout" in refused.stderr
    assert not (tmp_path / "holdout.json").exists()
    assert len(calls_at(tmp_path)) == 40


def test_settings_threshold_reaches_the_verdict_judges_and_is_pinned_in_the_freeze(
    tmp_path: Path,
) -> None:
    identities = {}
    for name, settings in (("default", "{}"), ("strict", '{"threshold": 0.8}')):
        directory = tmp_path / name
        directory.mkdir()
        fixtures = fixtures_at(directory)
        module = module_at(directory)
        module.write_text(
            module.read_text(encoding="utf-8").replace("settings = {}", f"settings = {settings}"),
            encoding="utf-8",
        )
        run = run_at(directory, module, fixtures=fixtures)
        assert run.returncode == 0, run.stderr
        freeze = json.loads((directory / "freeze.json").read_text(encoding="utf-8"))
        report = json.loads((directory / "dev.json").read_text(encoding="utf-8"))
        faithfulness = report["reports"][0]
        assert freeze["settings"] == ({} if name == "default" else {"threshold": 0.8})
        assert [row.get("threshold") for row in freeze["recipes"]] == [
            0.5 if name == "default" else 0.8,
            None,
        ]
        # The fake client answers 0.75 and 0.65: the mean 0.7 passes at 0.5 and fails at 0.8.
        assert all(item["judgeLabel"] is (name == "default") for item in faithfulness["results"])
        identities[name] = faithfulness["judge"]["settingsHash"]
    assert identities["default"] != identities["strict"]


@pytest.mark.parametrize("found", ["both", "neither"])
def test_both_or_neither_port_is_refused_before_report_reservation(
    tmp_path: Path, found: str
) -> None:
    module = module_at(tmp_path)
    module.write_text(
        "settings = {}\n" + ("model = {}\ndecisions = {}\n" if found == "both" else ""),
        encoding="utf-8",
    )
    refused = run_at(tmp_path, module)
    assert refused.returncode != 0
    assert (
        f"The supplied module must export exactly one of model or decisions; got {found}"
        in refused.stderr
    )
    assert not (tmp_path / "dev.json").exists()
    assert not (tmp_path / "freeze.json").exists()
    assert calls_at(tmp_path) == []


def test_the_default_folder_with_preference_is_refused_before_reservation_or_calls(
    tmp_path: Path,
) -> None:
    refused = run_at(tmp_path, module_at(tmp_path))
    assert refused.returncode != 0
    assert (
        "preference: no decision path; use --fixtures with only supported recipes" in refused.stderr
    )
    assert not (tmp_path / "dev.json").exists()
    assert not (tmp_path / "freeze.json").exists()
    assert calls_at(tmp_path) == []


def test_every_supported_recipe_checks_locally_including_projections_and_spans() -> None:
    async def check() -> None:
        for item in LOADED:
            fixture = item["fixture"]
            if fixture["id"] == "preference":
                continue
            requests, identity = await check_decision_fixture(fixture)
            assert len(requests) == len(fixture["cases"])
            assert identity["decisionSetVersion"] == "1"

    asyncio.run(check())


def test_malformed_evidence_and_oversized_decision_requests_are_refused_in_preflight() -> None:
    broken = copy.deepcopy(
        next(item["fixture"] for item in LOADED if item["fixture"]["id"] == "faithfulness")
    )
    broken["cases"][0]["output"].pop("answer")
    with pytest.raises(ValueError, match=r"evidence\.answer"):
        asyncio.run(check_decision_fixture(broken))
    broken["cases"][0]["output"]["answer"] = "x" * 65_536
    with pytest.raises(ValueError, match=r"UTF-8 bytes \(limit 65536\)"):
        asyncio.run(check_decision_fixture(broken))


def test_missing_reply_pins_refuse_before_holdout_and_a_changed_reply_model_fails_after_scoring(
    tmp_path: Path,
) -> None:
    fixtures = fixtures_at(tmp_path)
    module = module_at(tmp_path)
    development = run_at(tmp_path, module, fixtures=fixtures)
    assert development.returncode == 0, development.stderr
    path = tmp_path / "freeze.json"
    frozen = json.loads(path.read_text(encoding="utf-8"))
    missing = copy.deepcopy(frozen)
    for row in missing["recipes"]:
        del row["replyModels"]
    path.write_text(json.dumps(missing), encoding="utf-8")
    refused = run_at(tmp_path, module, mode="holdout", report="holdout.json", fixtures=fixtures)
    assert (
        "Frozen decision reply models are missing; complete development before holdout"
        in refused.stderr
    )
    assert not (tmp_path / "holdout.json").exists()
    assert len(calls_at(tmp_path)) == 40
    path.write_text(json.dumps(frozen), encoding="utf-8")
    module.write_text(
        module.read_text(encoding="utf-8").replace("decision-snapshot", "another-snapshot"),
        encoding="utf-8",
    )
    changed = run_at(tmp_path, module, mode="holdout", report="holdout.json", fixtures=fixtures)
    assert changed.returncode != 0
    failure = json.loads((tmp_path / "holdout.json").read_text(encoding="utf-8"))
    assert "frozen decision reply models changed; do not tune on holdout" in failure["error"]
    assert failure["completed"][0]["replyModels"] == ["another-snapshot"]


def test_changed_reply_models_and_invalid_answers_are_both_reported_without_changing_the_freeze(
    tmp_path: Path,
) -> None:
    fixtures = fixtures_at(tmp_path)
    module = module_at(tmp_path)
    development = run_at(tmp_path, module, fixtures=fixtures)
    assert development.returncode == 0, development.stderr
    frozen = (tmp_path / "freeze.json").read_bytes()
    module.write_text(
        module.read_text(encoding="utf-8")
        + """
decide = decisions.decide
async def changed(request):
    reply = await decide(request)
    return DecisionReply("changed-snapshot", [], usage=reply.usage)
decisions.decide = changed
""",
        encoding="utf-8",
    )
    changed = run_at(tmp_path, module, mode="holdout", report="holdout.json", fixtures=fixtures)
    assert changed.returncode != 0
    failure = json.loads((tmp_path / "holdout.json").read_text(encoding="utf-8"))
    assert failure["error"] == (
        "Error: faithfulness: frozen decision reply models changed; do not tune on holdout; "
        "Calibration is incomplete: require every case scored and zero errors; "
        "inspect the saved report"
    )
    assert len(failure["completed"]) == 1
    report = failure["completed"][0]
    assert report["replyModels"] == ["changed-snapshot"]
    assert report["complete"] is False
    assert report["n"] == 0
    assert len(report["errors"]) == 20
    assert all("answer" in error["message"] for error in report["errors"])
    assert report["decisionResults"] == []
    assert len(calls_at(tmp_path)) == 60
    assert (tmp_path / "freeze.json").read_bytes() == frozen


def test_no_reply_outage_reports_incomplete_calibration_without_a_model_change(
    tmp_path: Path,
) -> None:
    fixtures = fixtures_at(tmp_path)
    module = module_at(tmp_path)
    development = run_at(tmp_path, module, fixtures=fixtures)
    assert development.returncode == 0, development.stderr
    frozen = (tmp_path / "freeze.json").read_bytes()
    module.write_text(
        module.read_text(encoding="utf-8")
        + """
async def unavailable(request):
    raise RuntimeError("decision service unavailable")
decisions.decide = unavailable
""",
        encoding="utf-8",
    )
    outage = run_at(tmp_path, module, mode="holdout", report="holdout.json", fixtures=fixtures)
    assert outage.returncode != 0
    failure = json.loads((tmp_path / "holdout.json").read_text(encoding="utf-8"))
    assert failure["error"] == (
        "Error: Calibration is incomplete: require every case scored and zero errors; "
        "inspect the saved report"
    )
    assert len(failure["completed"]) == 2
    for report in failure["completed"]:
        assert report["replyModels"] == []
        assert report["complete"] is False
        assert report["n"] == 0
        assert len(report["errors"]) == 20
        assert all("decision service unavailable" in error["message"] for error in report["errors"])
        assert report["decisionResults"] == []
    assert len(calls_at(tmp_path)) == 40
    assert (tmp_path / "freeze.json").read_bytes() == frozen


def test_complete_scoring_requires_the_exact_frozen_reply_model_list(tmp_path: Path) -> None:
    fixtures = fixtures_at(tmp_path)
    module = module_at(tmp_path)
    development = run_at(tmp_path, module, fixtures=fixtures)
    assert development.returncode == 0, development.stderr
    path = tmp_path / "freeze.json"
    snapshot = json.loads(path.read_text(encoding="utf-8"))
    snapshot["recipes"][0]["replyModels"].append("unobserved-snapshot")
    frozen = json.dumps(snapshot).encode()
    path.write_bytes(frozen)
    holdout = run_at(tmp_path, module, mode="holdout", report="holdout.json", fixtures=fixtures)
    assert holdout.returncode != 0
    failure = json.loads((tmp_path / "holdout.json").read_text(encoding="utf-8"))
    assert failure["error"] == (
        "Error: faithfulness: frozen decision reply models changed; do not tune on holdout"
    )
    assert len(failure["completed"]) == 1
    report = failure["completed"][0]
    assert report["complete"] is True
    assert report["replyModels"] == ["decision-snapshot"]
    assert report["n"] == 20
    assert report["errors"] == []
    assert path.read_bytes() == frozen


def test_decision_reply_errors_stay_separate_from_verdicts_and_keep_reported_usage() -> None:
    chosen = [item for item in LOADED if item["fixture"]["id"] == "faithfulness"]
    decisions = from_decision_function(
        "fake:invalid",
        lambda _request: DecisionReply(
            "invalid-snapshot", [], usage=TokenUsage(input_tokens=3, output_tokens=1, cost=0.001)
        ),
    )
    snapshot = asyncio.run(snapshot_of(chosen, decisions, {}))
    snapshot["recipes"][0]["replyModels"] = ["invalid-snapshot", "unobserved-snapshot"]
    run = asyncio.run(calibrate_recipes(chosen, decisions, snapshot, Run("holdout")))
    assert run["complete"] is False
    report = run["reports"][0]
    assert report["complete"] is False
    assert report["n"] == 0
    assert len(report["errors"]) == 6
    assert report["decisionResults"] == []
    assert report["usage"]["inputTokens"] == 18
    assert report["usage"]["outputTokens"] == 6
    assert report["usage"]["cost"] == pytest.approx(0.006)


def holdout_against(tmp_path: Path, frozen_threshold: float | str | None) -> tuple[Any, str]:
    """Holdout under the current judge against a freeze with this answer-correctness threshold."""
    chosen = [
        item
        for item in LOADED
        if item["fixture"]["id"] in ("answer-correctness", "context-sufficiency")
    ]
    decisions = from_decision_function("fake:decision", lambda _request: DecisionReply("m", []))
    snapshot = asyncio.run(snapshot_of(chosen, decisions, {}))
    frozen = copy.deepcopy(snapshot)
    for item in frozen["recipes"]:
        item["replyModels"] = ["m"]
    pinned = next(item for item in frozen["recipes"] if item["id"] == "answer-correctness")
    if frozen_threshold == "absent":
        del pinned["threshold"]
    elif frozen_threshold != "same":
        pinned["threshold"] = frozen_threshold
    path = tmp_path / "freeze.json"
    path.write_text(json.dumps(frozen), encoding="utf-8")
    try:
        freeze_snapshot(snapshot, "holdout", path)
    except ValueError as error:
        return snapshot, str(error)
    return snapshot, "accepted"


def test_the_freeze_pins_the_default_threshold_of_a_verdict_metric_and_none_for_a_label_metric(
    tmp_path: Path,
) -> None:
    snapshot, outcome = holdout_against(tmp_path, "same")
    assert {row["id"]: row.get("threshold") for row in snapshot["recipes"]} == {
        "answer-correctness": 0.55,
        "context-sufficiency": None,
    }
    assert outcome == "accepted"


@pytest.mark.parametrize(
    ("frozen", "shown"),
    [(0.5, "0.5"), ("absent", "none"), (None, "null")],
    ids=[
        "the old default of 0.5",
        "before the threshold was recorded",
        "a null threshold",
    ],
)
def test_a_freeze_from_another_effective_threshold_is_refused_naming_both_values(
    tmp_path: Path, frozen: float | str | None, shown: str
) -> None:
    _snapshot, outcome = holdout_against(tmp_path, frozen)
    assert outcome == (
        f"answer-correctness: frozen threshold is {shown} and the judge's is 0.55; "
        "do not tune on holdout"
    )


def test_the_command_refuses_a_changed_frozen_threshold_before_reservation_or_calls(
    tmp_path: Path,
) -> None:
    fixtures = fixtures_at(tmp_path)
    module = module_at(tmp_path)
    development = run_at(tmp_path, module, fixtures=fixtures)
    assert development.returncode == 0, development.stderr
    path = tmp_path / "freeze.json"
    frozen = json.loads(path.read_text(encoding="utf-8"))
    next(row for row in frozen["recipes"] if row["id"] == "faithfulness")["threshold"] = 0.8
    path.write_text(json.dumps(frozen), encoding="utf-8")
    refused = run_at(tmp_path, module, mode="holdout", report="holdout.json", fixtures=fixtures)
    assert refused.returncode != 0
    assert (
        "faithfulness: frozen threshold is 0.8 and the judge's is 0.5; do not tune on holdout"
        in refused.stderr
    )
    assert not (tmp_path / "holdout.json").exists()
    assert len(calls_at(tmp_path)) == 40
