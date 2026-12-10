"""Hybrid calibration end to end, with fake clients only and no network."""

from __future__ import annotations

import asyncio
import copy
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any, Literal

import pytest
from calibrate import snapshot_of
from recipes import HybridClients, LoadedRecipe, check_hybrid_fixture, dry_items, read_fixtures
from support import read_spec

from trialkit.judge import ModelReply, from_function

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "examples/metric-recipes/calibrate.py"
LOADED = read_fixtures()
HYBRID = ["faithfulness", "answer-relevance"]
# The recipe version of each hybrid scorer.
HYBRID_VERSION = {"faithfulness": 1, "answer-relevance": 1}


def with_answers(fixture: dict[str, Any]) -> dict[str, Any]:
    """The shipped fixtures hold a blank answer, which hybrid refuses as misuse: give it text."""
    copied = copy.deepcopy(fixture)
    for row in copied["cases"]:
        if not str(row["output"].get("answer") or "").strip():
            row["output"]["answer"] = "An answer."
    return copied


def fixtures_at(directory: Path, ids: list[str] | None = None) -> Path:
    """A folder of real-form fixtures: 20 cases in each split, made from the shipped ones."""
    folder = directory / "fixtures"
    folder.mkdir()
    for recipe_id in ids or HYBRID:
        original = with_answers(
            next(item["fixture"] for item in LOADED if item["fixture"]["id"] == recipe_id)
        )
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


def module_at(
    directory: Path,
    exports: str = "hybrid",
    *,
    priced: bool = True,
    decision_id: str = "fake:decision",
    fallback: bool | Literal["decisions-down"] = False,
) -> Path:
    """A module with a fake extractor and a fake decision client. It records every call.

    The extractor always reports a cost; the decision client does so when `priced`.
    """
    path = directory / "hybrid.py"
    parts = [
        """
import json
import threading
from pathlib import Path
from trialkit.core import DecisionReply, TokenUsage
from trialkit.judge import ModelReply, from_function

USAGE = TokenUsage(input_tokens=10, output_tokens=2, reasoning_tokens=1, cost=0.001)
UNPRICED = TokenUsage(input_tokens=10, output_tokens=2, reasoning_tokens=1)
# A text model runs in a worker thread, so calls can overlap: write one line at a time.
LOCK = threading.Lock()

def log(stage, request):
    directory = Path(__file__).parent
    if not (directory / "freeze.json").exists():
        raise RuntimeError("freeze first")
    if not any((directory / name).exists() and (directory / name).read_text() == ""
               for name in ("dev.json", "holdout.json")):
        raise RuntimeError("reserve report first")
    with LOCK, (directory / "calls.jsonl").open("a", encoding="utf-8") as stream:
        stream.write(json.dumps({"stage": stage, "request": request}) + "\\n")
"""
    ]
    if "hybrid" in exports or "extractor" in exports:
        parts.append(
            """
def generate(request):
    answer = json.loads(request.messages[1].content)["answer"]
    log("extractor", {"messages": [m.content for m in request.messages],
                      "temperature": request.temperature})
    return ModelReply(text=json.dumps({"items": [answer]}), model="extractor-snapshot", usage=USAGE)

extractor = from_function("fake:extractor", generate)
"""
        )
    if "hybrid" in exports or "decisions" in exports:
        parts.append(
            """
class FakeDecision:
    id = "DECISION_ID"
    async def decide(self, request):
        log("decisions", {"state": request.state, "questions": request.questions})
        if DOWN:
            raise RuntimeError("decision service down")
        answers = [{"kind": q["kind"], "name": q["name"], "probability": PROBABILITY}
                   for q in request.questions]
        return DecisionReply("decision-snapshot", answers, usage=DECISION_USAGE)

decisions = FakeDecision()
"""
        )
    if fallback:
        parts.append(
            """
def generate_fallback(request):
    log("fallback", {"messages": [m.content for m in request.messages]})
    questions = json.loads(request.messages[1].content)["questions"]
    answers = [{"name": question["name"], "answer": "yes"} for question in questions]
    return ModelReply(text=json.dumps({"answers": answers}), model="fallback-snapshot", usage=USAGE)

fallback = from_function("fake:fallback", generate_fallback)
"""
        )
    if "model" in exports:
        parts.append("model = from_function('fake:model', lambda request: 1 / 0)\n")
    text = "".join(parts).replace("DECISION_ID", decision_id)
    text = text.replace("DECISION_USAGE", "USAGE" if priced else "UNPRICED")
    text += f"\nPROBABILITY = 1\nDOWN = {fallback == 'decisions-down'}\n"
    # Faithfulness judges sentences by default: these runs ask for claims, to call the extractor.
    text += "settings = {'temperature': 0, 'items': 'claims'}\n"
    path.write_text(text, encoding="utf-8")
    return path


def run_at(
    module: Path,
    *,
    mode: str = "development",
    report: str = "dev.json",
    fixtures: Path | None = None,
    extra: list[str] | None = None,
) -> subprocess.CompletedProcess[str]:
    args = [
        sys.executable,
        str(SCRIPT),
        str(module),
        mode,
        str(module.parent / "freeze.json"),
        str(module.parent / report),
        "--concurrency",
        "3",
    ]
    if fixtures is not None:
        args.extend(("--fixtures", str(fixtures)))
    args.extend(extra or [])
    # The tests rewrite one module between runs: a stale bytecode file of the same size and second
    # would run the old module.
    env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
    return subprocess.run(
        args, cwd=ROOT, capture_output=True, text=True, check=False, timeout=120, env=env
    )


def calls_at(directory: Path) -> list[Any]:
    path = directory / "calls.jsonl"
    return (
        [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
        if path.exists()
        else []
    )


def test_development_and_holdout_use_both_clients_and_keep_identity_usage_and_reply_models(
    tmp_path: Path,
) -> None:
    fixtures = fixtures_at(tmp_path)
    module = module_at(tmp_path)
    development = run_at(module, fixtures=fixtures)
    assert development.returncode == 0, development.stderr
    freeze = json.loads((tmp_path / "freeze.json").read_text(encoding="utf-8"))
    assert freeze["extractor"] == "fake:extractor"
    assert freeze["decisions"] == "fake:decision"
    assert "model" not in freeze
    # The module's `settings.temperature` reaches neither client, and the run still passes.
    assert freeze["settings"] == {"temperature": 0, "items": "claims"}
    for row in freeze["recipes"]:
        assert row["hybridTemplate"] == f"{row['id']}-hybrid@{HYBRID_VERSION[row['id']]}"
        assert row["replyModels"] == ["decision-snapshot"]
        assert row["extractorReplyModels"] == ["extractor-snapshot"]
        for field in ("hybridPromptHash", "requestsHash", "templateHash"):
            assert re.fullmatch(r"sha256:[a-f0-9]{64}", row[field])
    holdout = run_at(module, mode="holdout", report="holdout.json", fixtures=fixtures)
    assert holdout.returncode == 0, holdout.stderr
    for name in ("dev.json", "holdout.json"):
        report = json.loads((tmp_path / name).read_text(encoding="utf-8"))
        assert report["complete"] is True
        assert report["extractor"] == "fake:extractor"
        assert report["decisions"] == "fake:decision"
        assert [row["id"] for row in report["reports"]] == HYBRID
        for row in report["reports"]:
            assert row["n"] == 20
            assert row["errors"] == []
            assert row["judge"]["template"] == f"{row['id']}-hybrid@{HYBRID_VERSION[row['id']]}"
            assert row["judge"]["model"] == "fake:extractor"
            assert row["replyModels"] == ["decision-snapshot"]
            assert row["extractorReplyModels"] == ["extractor-snapshot"]
            assert [item["caseId"] for item in row["decisionResults"]] == [
                item["caseId"] for item in row["results"]
            ]
            # One request per stage and case: 20 cases, 10 input tokens per call.
            assert row["usage"]["inputTokens"] == 400
            assert row["usage"]["outputTokens"] == 80
            assert row["usage"]["reasoningTokens"] == 40
            assert row["usage"]["cost"] == pytest.approx(0.04)
    calls = calls_at(tmp_path)
    assert len(calls) == 160
    # Calls overlap at concurrency 3, so find the first of each stage.
    extraction = next(call for call in calls if call["stage"] == "extractor")
    decision = next(call for call in calls if call["stage"] == "decisions")
    assert extraction["stage"] == "extractor"
    assert extraction["request"]["temperature"] is None
    assert list(json.loads(extraction["request"]["messages"][1])) == ["answer"]
    assert decision["stage"] == "decisions"
    assert isinstance(decision["request"]["state"]["request"], str)
    assert decision["request"]["state"]["items"][0]["id"] == 1
    # The decision client is not a text-model one, so the caveat does not apply.
    assert "Hybrid wiring" not in holdout.stdout


def test_the_caveat_prints_only_for_a_decision_client_whose_id_says_a_text_model_decides(
    tmp_path: Path,
) -> None:
    fixtures = fixtures_at(tmp_path)
    module = module_at(tmp_path, decision_id="text-decisions:fake")
    development = run_at(module, fixtures=fixtures)
    assert development.returncode == 0, development.stderr
    assert (
        "Hybrid wiring: extractor fake:extractor, decisions text-decisions:fake. A text-model "
        "decision step gives probabilities of 1, 0 or 0.5; it is not a probability-calibrated "
        "decision model."
    ) in development.stdout


def test_a_cost_is_reported_only_when_both_stages_report_one(tmp_path: Path) -> None:
    fixtures = fixtures_at(tmp_path)
    module = module_at(tmp_path, priced=False)
    development = run_at(module, fixtures=fixtures)
    assert development.returncode == 0, development.stderr
    report = json.loads((tmp_path / "dev.json").read_text(encoding="utf-8"))
    for row in report["reports"]:
        assert row["usage"]["inputTokens"] == 400
        assert "cost" not in row["usage"]
    assert "cost n/a" in development.stdout


@pytest.mark.parametrize("field", ["extractor", "decisions", "hybridTemplate", "hybridPromptHash"])
def test_a_changed_frozen_identity_is_refused_before_reservation_or_calls(
    tmp_path: Path, field: str
) -> None:
    fixtures = fixtures_at(tmp_path)
    module = module_at(tmp_path)
    assert run_at(module, fixtures=fixtures).returncode == 0
    path = tmp_path / "freeze.json"
    frozen = json.loads(path.read_text(encoding="utf-8"))
    if field in ("extractor", "decisions"):
        frozen[field] = "another:client"
    else:
        frozen["recipes"][0][field] = "changed"
    path.write_text(json.dumps(frozen), encoding="utf-8")
    refused = run_at(module, mode="holdout", report="holdout.json", fixtures=fixtures)
    assert refused.returncode != 0
    assert "do not tune on holdout" in refused.stderr
    assert not (tmp_path / "holdout.json").exists()
    assert len(calls_at(tmp_path)) == 80


def threshold_module(directory: Path, settings: dict[str, Any]) -> Path:
    """A hybrid module whose decision client answers yes with probability 0.4."""
    module = module_at(directory)
    text = module.read_text(encoding="utf-8").replace("PROBABILITY = 1", "PROBABILITY = 0.4")
    module.write_text(text + f"settings = {settings!r}\n", encoding="utf-8")
    return module


def _threshold_verdicts(tmp_path: Path, fixtures: Path, settings: dict[str, Any]) -> set[Any]:
    for name in ("dev.json", "freeze.json"):
        (tmp_path / name).unlink(missing_ok=True)
    module = threshold_module(tmp_path, settings)
    run = run_at(module, fixtures=fixtures)
    assert run.returncode == 0, run.stderr
    body = json.loads((tmp_path / "dev.json").read_text(encoding="utf-8"))
    return {row["judgeLabel"] for row in body["reports"][0]["results"]}


def test_settings_threshold_applies_to_every_item_and_is_pinned_in_the_freeze(
    tmp_path: Path,
) -> None:
    fixtures = fixtures_at(tmp_path, ["faithfulness"])
    # A yes probability of 0.4 fails the default threshold of 0.5 and passes 0.3.
    sentences = {"items": "sentences"}
    assert _threshold_verdicts(tmp_path, fixtures, sentences) == {False}
    assert _threshold_verdicts(tmp_path, fixtures, {**sentences, "threshold": 0.3}) == {True}
    freeze = json.loads((tmp_path / "freeze.json").read_text(encoding="utf-8"))
    assert freeze["settings"] == {"items": "sentences", "threshold": 0.3}
    # A holdout with another threshold is another freeze.
    module = threshold_module(tmp_path, {"items": "sentences", "threshold": 0.9})
    refused = run_at(module, mode="holdout", report="holdout.json", fixtures=fixtures)
    assert refused.returncode != 0
    assert "do not tune on holdout" in refused.stderr
    assert not (tmp_path / "holdout.json").exists()


def test_claims_are_judged_by_the_band_and_penalizing_ambiguous_claims_fails_an_idk_claim(
    tmp_path: Path,
) -> None:
    fixtures = fixtures_at(tmp_path, ["faithfulness"])

    def verdicts(settings: dict[str, Any]) -> set[Any]:
        for name in ("dev.json", "freeze.json"):
            (tmp_path / name).unlink(missing_ok=True)
        module = threshold_module(tmp_path, settings)
        text = module.read_text(encoding="utf-8").replace("PROBABILITY = 0.4", "PROBABILITY = 0.5")
        module.write_text(text, encoding="utf-8")
        run = run_at(module, fixtures=fixtures)
        assert run.returncode == 0, run.stderr
        body = json.loads((tmp_path / "dev.json").read_text(encoding="utf-8"))
        report = body["reports"][0]
        # A yes probability of 0.5 is between 0.35 and 0.65: the verdict idk.
        assert report["decisionResults"][0]["questions"][0]["verdict"] == "idk"
        return {row["judgeLabel"] for row in report["results"]}

    assert verdicts({"items": "claims"}) == {True}
    assert verdicts({"items": "claims", "penalizeAmbiguousClaims": True}) == {False}
    freeze = json.loads((tmp_path / "freeze.json").read_text(encoding="utf-8"))
    assert freeze["settings"] == {"items": "claims", "penalizeAmbiguousClaims": True}


def test_settings_threshold_is_refused_for_claims_before_any_call(tmp_path: Path) -> None:
    fixtures = fixtures_at(tmp_path, ["faithfulness"])
    refused = run_at(
        threshold_module(tmp_path, {"items": "claims", "threshold": 0.5}), fixtures=fixtures
    )
    assert refused.returncode != 0
    assert "hybrid.threshold is not available" in refused.stderr
    assert calls_at(tmp_path) == []


def test_settings_threshold_is_refused_in_a_text_model_run(tmp_path: Path) -> None:
    fixtures = fixtures_at(tmp_path, ["faithfulness"])
    module = module_at(tmp_path, "model")
    module.write_text(module.read_text(encoding="utf-8") + 'settings = {"threshold": 0.5}\n')
    refused = run_at(module, fixtures=fixtures)
    assert refused.returncode != 0
    assert "settings.threshold is for decision and hybrid runs only" in refused.stderr
    assert not (tmp_path / "dev.json").exists()
    assert not (tmp_path / "freeze.json").exists()


def test_each_decision_client_has_its_own_freeze() -> None:
    chosen: list[LoadedRecipe] = [
        {"fixture": with_answers(item["fixture"]), "fixture_hash": item["fixture_hash"]}
        for item in LOADED
        if item["fixture"]["id"] == "faithfulness"
    ]
    extractor = from_function("fake:extractor", lambda _request: ModelReply(text="", model="x"))

    class Decide:
        def __init__(self, client_id: str) -> None:
            self.id = client_id

        async def decide(self, _request: Any) -> Any:
            raise AssertionError("no call")

    first = asyncio.run(
        snapshot_of(
            chosen, HybridClients(extractor=extractor, decisions=Decide("typesafe:one")), {}
        )
    )
    second = asyncio.run(
        snapshot_of(
            chosen, HybridClients(extractor=extractor, decisions=Decide("openrouter:two")), {}
        )
    )
    assert first["decisions"] == "typesafe:one"
    assert second["decisions"] == "openrouter:two"
    assert first["recipes"] == second["recipes"]


@pytest.mark.parametrize(
    ("exports", "message"),
    [
        ("extractor-model", "exports extractor with model"),
        ("extractor", "got neither"),
        ("hybrid-model", "got both"),
    ],
)
def test_incompatible_exports_are_refused_before_reservation(
    tmp_path: Path, exports: str, message: str
) -> None:
    refused = run_at(module_at(tmp_path, exports))
    assert refused.returncode != 0
    assert message in refused.stderr
    assert not (tmp_path / "dev.json").exists()
    assert not (tmp_path / "freeze.json").exists()
    assert calls_at(tmp_path) == []


@pytest.mark.parametrize(
    ("recipe_id", "ids"),
    [
        ("context-sufficiency", ["faithfulness", "context-sufficiency"]),
        ("preference", ["faithfulness", "preference"]),
    ],
)
def test_a_recipe_without_a_hybrid_path_is_refused_before_reservation_or_calls(
    tmp_path: Path, recipe_id: str, ids: list[str]
) -> None:
    module = module_at(tmp_path)
    refused = run_at(module, fixtures=fixtures_at(tmp_path, ids))
    assert refused.returncode != 0
    assert f"{recipe_id}: no hybrid path; use --fixtures with only supported recipes" in (
        refused.stderr
    )
    assert not (tmp_path / "dev.json").exists()
    assert not (tmp_path / "freeze.json").exists()
    assert calls_at(tmp_path) == []


def test_a_freeze_without_both_reply_pins_is_refused_before_holdout(tmp_path: Path) -> None:
    fixtures = fixtures_at(tmp_path)
    module = module_at(tmp_path)
    assert run_at(module, fixtures=fixtures).returncode == 0
    path = tmp_path / "freeze.json"
    frozen = json.loads(path.read_text(encoding="utf-8"))
    del frozen["recipes"][1]["extractorReplyModels"]
    path.write_text(json.dumps(frozen), encoding="utf-8")
    refused = run_at(module, mode="holdout", report="holdout.json", fixtures=fixtures)
    assert refused.returncode != 0
    assert (
        "Frozen decision reply models are missing; complete development before holdout"
        in refused.stderr
    )
    assert not (tmp_path / "holdout.json").exists()


@pytest.mark.parametrize(
    ("snapshot", "kind"), [("extractor-snapshot", "extractor"), ("decision-snapshot", "decision")]
)
def test_a_changed_reply_model_stops_the_run_after_scoring(
    tmp_path: Path, snapshot: str, kind: str
) -> None:
    fixtures = fixtures_at(tmp_path)
    module = module_at(tmp_path)
    assert run_at(module, fixtures=fixtures).returncode == 0
    module.write_text(
        module.read_text(encoding="utf-8").replace(f'"{snapshot}"', '"another-snapshot"'),
        encoding="utf-8",
    )
    changed = run_at(module, mode="holdout", report="holdout.json", fixtures=fixtures)
    assert changed.returncode != 0
    failure = json.loads((tmp_path / "holdout.json").read_text(encoding="utf-8"))
    assert failure["error"] == (
        f"Error: faithfulness: frozen {kind} reply models changed; do not tune on holdout"
    )
    report = failure["completed"][-1]
    assert report["extractorReplyModels" if kind == "extractor" else "replyModels"] == [
        "another-snapshot"
    ]


def test_every_shipped_hybrid_recipe_checks_locally_with_the_fake_extractor() -> None:
    async def check() -> None:
        for item in LOADED:
            fixture = item["fixture"]
            if fixture["id"] not in HYBRID:
                continue
            requests, identity = await check_hybrid_fixture(
                with_answers(fixture), {"items": "claims"}
            )
            # One decision request and one extractor request per case.
            assert len(requests) == 2 * len(fixture["cases"])
            version = HYBRID_VERSION[fixture["id"]]
            assert identity["hybridTemplate"] == f"{fixture['id']}-hybrid@{version}"
            assert re.fullmatch(r"sha256:[a-f0-9]{64}", identity["hybridPromptHash"])

    asyncio.run(check())


def test_an_oversized_decision_request_is_refused_in_preflight() -> None:
    broken = with_answers(
        next(item["fixture"] for item in LOADED if item["fixture"]["id"] == "answer-relevance")
    )
    broken["cases"][0]["evalCase"]["input"]["question"] = "x" * 65_536
    with pytest.raises(ValueError, match=r"UTF-8 bytes \(limit 65536\)"):
        asyncio.run(check_hybrid_fixture(broken))


@pytest.mark.parametrize("row", read_spec("metric-recipes/hybrid-items.json")["cases"])
def test_the_fake_extractor_splits_answers_as_the_shared_fixture_says(row: dict[str, Any]) -> None:
    assert dry_items(row["answer"]) == row["items"]


def _calls_of(directory: Path, stage: str) -> list[Any]:
    return [call for call in calls_at(directory) if call["stage"] == stage]


def test_faithfulness_with_sentences_makes_no_extractor_call_and_pins_the_setting(
    tmp_path: Path,
) -> None:
    fixtures = fixtures_at(tmp_path, ["faithfulness"])
    module = module_at(tmp_path)
    module.write_text(
        module.read_text(encoding="utf-8") + 'settings = {"items": "sentences"}\n', encoding="utf-8"
    )
    run = run_at(module, fixtures=fixtures)
    assert run.returncode == 0, run.stderr
    assert _calls_of(tmp_path, "extractor") == []
    assert len(_calls_of(tmp_path, "decisions")) == 20
    freeze = json.loads((tmp_path / "freeze.json").read_text(encoding="utf-8"))
    assert freeze["settings"] == {"items": "sentences"}
    assert freeze["recipes"][0]["extractorReplyModels"] == []
    body = json.loads((tmp_path / "dev.json").read_text(encoding="utf-8"))
    assert body["reports"][0]["usage"]["inputTokens"] == 200
    # Another item rule is another freeze.
    module.write_text(
        module.read_text(encoding="utf-8") + 'settings = {"items": "claims"}\n', encoding="utf-8"
    )
    refused = run_at(module, mode="holdout", report="holdout.json", fixtures=fixtures)
    assert refused.returncode != 0
    assert "do not tune on holdout" in refused.stderr


def test_faithfulness_makes_no_extractor_call_when_the_module_sets_no_items(tmp_path: Path) -> None:
    fixtures = fixtures_at(tmp_path, ["faithfulness"])
    module = module_at(tmp_path)
    module.write_text(
        module.read_text(encoding="utf-8") + 'settings = {"temperature": 0}\n', encoding="utf-8"
    )
    run = run_at(module, fixtures=fixtures)
    assert run.returncode == 0, run.stderr
    assert _calls_of(tmp_path, "extractor") == []
    assert len(_calls_of(tmp_path, "decisions")) == 20
    freeze = json.loads((tmp_path / "freeze.json").read_text(encoding="utf-8"))
    assert freeze["settings"] == {"temperature": 0}


def test_settings_items_is_refused_in_a_run_that_is_not_hybrid(tmp_path: Path) -> None:
    fixtures = fixtures_at(tmp_path, ["faithfulness"])
    module = module_at(tmp_path, "model")
    module.write_text(module.read_text(encoding="utf-8") + 'settings = {"items": "claims"}\n')
    refused = run_at(module, fixtures=fixtures)
    assert refused.returncode != 0
    assert "settings.items is for hybrid runs only" in refused.stderr
    assert not (tmp_path / "dev.json").exists()


def test_the_fallback_is_in_the_freeze_and_the_identity_and_is_called_only_when_decisions_fail(
    tmp_path: Path,
) -> None:
    fixtures = fixtures_at(tmp_path, ["faithfulness"])
    assert run_at(module_at(tmp_path), fixtures=fixtures).returncode == 0
    without = json.loads((tmp_path / "freeze.json").read_text(encoding="utf-8"))
    assert "fallback" not in without
    for name in ("freeze.json", "dev.json", "calls.jsonl"):
        (tmp_path / name).unlink()
    module = module_at(tmp_path, fallback=True)
    run = run_at(module, fixtures=fixtures)
    assert run.returncode == 0, run.stderr
    freeze = json.loads((tmp_path / "freeze.json").read_text(encoding="utf-8"))
    assert freeze["fallback"] == "fake:fallback"
    # The fallback prompt is part of the judge identity, so another prompt hash is another freeze.
    assert freeze["recipes"][0]["hybridPromptHash"] != without["recipes"][0]["hybridPromptHash"]
    assert _calls_of(tmp_path, "fallback") == []
    body = json.loads((tmp_path / "dev.json").read_text(encoding="utf-8"))
    assert body["fallback"] == "fake:fallback"


def test_the_fallback_decides_a_calibration_and_its_reply_model_is_pinned(tmp_path: Path) -> None:
    fixtures = fixtures_at(tmp_path, ["faithfulness"])
    module = module_at(tmp_path, fallback="decisions-down")
    run = run_at(module, fixtures=fixtures)
    assert run.returncode == 0, run.stderr
    body = json.loads((tmp_path / "dev.json").read_text(encoding="utf-8"))
    report = body["reports"][0]
    assert (report["complete"], report["n"], report["errors"]) == (True, 20, [])
    assert report["replyModels"] == ["fallback-snapshot"]
    for result in report["decisionResults"]:
        assert result["fallback"] == {
            "model": "fallback-snapshot",
            "error": {
                "name": "InfrastructureError",
                "message": "hybrid decisions: judge model call failed: decision service down",
            },
        }
    # Each case: one extractor call and one fallback call, 10 input tokens each.
    assert report["usage"]["inputTokens"] == 400
    assert report["usage"]["outputTokens"] == 80
    assert len(_calls_of(tmp_path, "fallback")) == 20
    assert "faithfulness: fallback decided 20 of 20 cases" in run.stdout
    assert "faithfulness: fallback cases: faithfulness-development-0," in run.stdout
    freeze = json.loads((tmp_path / "freeze.json").read_text(encoding="utf-8"))
    assert freeze["recipes"][0]["replyModels"] == ["fallback-snapshot"]
    # A holdout whose fallback answers as another model is refused.
    module.write_text(
        module.read_text(encoding="utf-8").replace('"fallback-snapshot"', '"another-snapshot"'),
        encoding="utf-8",
    )
    changed = run_at(module, mode="holdout", report="holdout.json", fixtures=fixtures)
    assert changed.returncode != 0
    failure = json.loads((tmp_path / "holdout.json").read_text(encoding="utf-8"))
    assert failure["error"] == (
        "Error: faithfulness: frozen decision reply models changed; do not tune on holdout"
    )


def test_a_fallback_without_an_extractor_is_refused_before_reservation(tmp_path: Path) -> None:
    fixtures = fixtures_at(tmp_path, ["faithfulness"])
    refused = run_at(module_at(tmp_path, "decisions", fallback=True), fixtures=fixtures)
    assert refused.returncode != 0
    assert "exports fallback without extractor" in refused.stderr
    assert not (tmp_path / "dev.json").exists()


def test_faithfulness_is_checked_without_an_extractor_request_by_default() -> None:
    fixture = next(item["fixture"] for item in LOADED if item["fixture"]["id"] == "faithfulness")
    for settings in (None, {"items": "sentences"}):
        requests, _identity = asyncio.run(check_hybrid_fixture(with_answers(fixture), settings))
        assert len(requests) == len(fixture["cases"])
