"""Shared trial scripts exercise the real judges with fake models. No provider runs."""

from __future__ import annotations

import asyncio
import json
import re
from copy import deepcopy
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from calibrate import (
    calibrate_recipes,
    freeze_snapshot,
    parse_arguments,
    snapshot_of,
    summary_lines,
)
from recipes import Run, calibrate_recipe, read_fixtures, recipe_of, report_json, request_json
from support import FakeModel, fake_model, read_spec, replies_for, reply_for

from trialkit.core import (
    DecisionReply,
    DecisionRequest,
    EvalCase,
    TokenUsage,
    from_decision_function,
    wilson,
)
from trialkit.core.util import canonical_json
from trialkit.judge import (
    LabeledOutput,
    ModelReply,
    ModelRequest,
    calibrate,
    classifier_judge,
    from_function,
)

SHARED = read_spec("metric-recipes/trials.json")
LOADED = read_fixtures()


def fixture_of(recipe_id: str) -> dict[str, Any]:
    return deepcopy(next(item["fixture"] for item in LOADED if item["fixture"]["id"] == recipe_id))


def one_case(recipe_id: str, *, human: bool | str | None = None) -> dict[str, Any]:
    fixture = fixture_of(recipe_id)
    row = next(row for row in fixture["cases"] if row["split"] == "development")
    if human is not None:
        row["label"] = human
    fixture["cases"] = [row]
    return fixture


def model_for(row: dict[str, Any]) -> FakeModel:
    recipe = recipe_of(row["recipe"])
    replies: list[ModelReply | Exception] = []
    for index, label in enumerate(row["labels"]):
        if label is None:
            # A pairwise failure follows its first order, whose usage must still count.
            if recipe.calls == 2:
                replies.append(reply_for(label="B"))
            replies.append(RuntimeError("offline trial"))
            continue
        trial = index + 1
        answers = (
            [reply_for(label="A"), reply_for(label="A")]
            if row.get("orderFlip") == trial
            else replies_for(recipe, label=label)
        )
        replies.extend(
            replace(answer, json={**answer.json, "reason": f"Trial {trial}."}) for answer in answers
        )
    calls = 0

    def reply(_request: ModelRequest) -> ModelReply:
        nonlocal calls
        answer = replies[calls]
        calls += 1
        if isinstance(answer, Exception):
            raise answer
        return answer

    return fake_model(reply)


@pytest.mark.parametrize("text", SHARED["accepts"])
def test_trials_accepts(text: str) -> None:
    assert parse_arguments(["m", "pilot", "r", "--trials", text]).run.trials == int(text)


@pytest.mark.parametrize("text", SHARED["refusals"])
def test_trials_refuses_with_the_option_and_value(text: str) -> None:
    message = "--trials must be an odd integer from 1 to 9, got " + json.dumps(
        text, ensure_ascii=False
    )
    with pytest.raises(ValueError, match="^" + re.escape(message) + "$"):
        parse_arguments(["m", "pilot", "r", "--trials", text])


@pytest.mark.parametrize(
    ("argv", "message"),
    [
        (["m", "pilot", "r", "--trials"], "--trials needs a value"),
        (["m", "pilot", "r", "--trials", "--fixtures", "x"], "--trials needs a value"),
        (["m", "pilot", "r", "--trials", "3", "--trials", "5"], "--trials is given twice"),
        (["m", "pilot", "r", "--trials=3"], 'Unknown option "--trials=3"'),
    ],
)
def test_trial_option_mistakes_are_refused(argv: list[str], message: str) -> None:
    with pytest.raises(ValueError, match="^" + re.escape(message) + "$"):
        parse_arguments(argv)


@pytest.mark.parametrize("row", SHARED["rows"], ids=lambda row: row["name"])
def test_the_shared_repeated_judge_scripts(row: dict[str, Any]) -> None:
    fixture = one_case(row["recipe"], human=row["human"])
    recipe = recipe_of(row["recipe"])
    model = model_for(row)
    trials = len(row["labels"])
    report = asyncio.run(
        calibrate_recipe(fixture, model.model, {}, Run("development", trials=trials))
    )
    case_id = report["trialResults"][0]["caseId"]
    assert "unfoundQuotes" not in report
    assert report["trials"] == trials
    assert report["trialResults"] == [
        {"caseId": case_id, "human": row["human"], "judgeLabels": row["labels"]}
    ]
    assert len(model.requests) == trials * recipe.calls
    successful_calls = trials * recipe.calls - row["labels"].count(None)
    assert report["usage"]["inputTokens"] == 3 * successful_calls
    assert report["usage"]["outputTokens"] == 2 * successful_calls
    if successful_calls:
        assert report["usage"]["cost"] == 0.25 * successful_calls
    count = 0 if row["verdict"] is None else 1
    assert report["n"] == count
    assert report["complete"] is (count == 1)
    assert report["trialAgreement"] == {
        "n": count,
        "unanimous": int(row["unanimous"]),
        "rate": None if count == 0 else int(row["unanimous"]),
    }
    rate = "n/a" if count == 0 else "1.000" if row["unanimous"] else "0.000"
    assert summary_lines(report)[-1] == (
        f"{row['recipe']}: trials {trials}, unanimous {rate} ({int(row['unanimous'])}/{count})"
    )
    if row["verdict"] is None:
        assert report["results"] == report["disagreements"] == report["orderFlips"] == []
        assert report["confusion"] == {}
        assert report["judge"] is None
        assert len(report["errors"]) == 1
        assert report["errors"][0]["caseId"] == case_id
        assert f"trial {row['labels'].index(None) + 1}:" in report["errors"][0]["message"]
        assert "offline trial" in report["errors"][0]["message"]
    else:
        assert report["results"] == [
            {"caseId": case_id, "human": row["human"], "judgeLabel": row["verdict"]}
        ]
        assert report["errors"] == []
        agreed = int(row["human"] == row["verdict"])
        assert report["agreement"] == agreed
        interval = wilson(agreed, 1)
        assert report["agreementInterval"] == {"low": interval.low, "high": interval.high}
        human_key = str(row["human"]).lower() if isinstance(row["human"], bool) else row["human"]
        verdict_key = (
            str(row["verdict"]).lower() if isinstance(row["verdict"], bool) else row["verdict"]
        )
        labels = {human_key, verdict_key}
        assert report["confusion"] == {
            human: {judge: int(human == human_key and judge == verdict_key) for judge in labels}
            for human in labels
        }
        if not agreed:
            assert len(report["disagreements"]) == 1
            assert (
                f"Trial {row['labels'].index(row['verdict']) + 1}."
                in report["disagreements"][0]["reason"]
            )
        assert report["orderFlips"] == ([case_id] if row.get("orderFlip") else [])
        single_row = {**row, "labels": [row["verdict"]], "orderFlip": None}
        single = asyncio.run(
            calibrate_recipe(fixture, model_for(single_row).model, {}, Run("development"))
        )
        assert report["judge"] == single["judge"]
    if recipe.project:
        assert report["coverage"]["expected"] == 1
        assert report["coverage"]["scored"] == count
        assert report["coverage"]["targets"][0]["caseId"] == case_id
        assert report["coverage"]["targets"][0]["verdict"] == row["verdict"]
    # Requests repeat byte for byte, with preference retaining its two distinct orders.
    requests = [canonical_json(request_json(request)) for request in model.requests]
    for index, request in enumerate(requests):
        assert request == requests[index % recipe.calls]


def test_report_json_keeps_match_counts_even_for_a_clean_list() -> None:
    shared = read_spec("classifier-matches.json")
    for row in (shared["calibration"], shared["calibration"]["clean"]):
        payload = {"reason": "Checked the interaction.", "matches": row["matches"]}

        def reply(_request: ModelRequest, data: dict[str, Any] = payload) -> ModelReply:
            return ModelReply(text="", model="fake", json=data)

        model = fake_model(reply)
        judge = classifier_judge(
            model=model.model, choices=shared["choices"], rubric="Identify issues.", match="all"
        )
        labeled = [LabeledOutput(EvalCase("c", shared["input"]), shared["output"], label=False)]
        assert (
            report_json(asyncio.run(calibrate(judge, labeled)))["unfoundQuotes"]
            == row["unfoundQuotes"]
        )


def test_unanimous_cases_count_once_and_errors_leave_both_denominators() -> None:
    fixture = fixture_of("faithfulness")
    fixture["cases"] = [row for row in fixture["cases"] if row["split"] == "development"][:3]
    script = iter([True, True, True, False, True, True, True, None, True])

    def reply(_request: ModelRequest) -> ModelReply:
        label = next(script)
        if label is None:
            raise RuntimeError("offline")
        return reply_for(label=label)

    model = fake_model(reply)
    report = asyncio.run(calibrate_recipe(fixture, model.model, {}, Run("development", trials=3)))
    assert report["trialAgreement"] == {"n": 2, "unanimous": 1, "rate": 0.5}
    assert [row["caseId"] for row in report["results"]] == [
        row["evalCase"]["id"] for row in fixture["cases"][:2]
    ]
    assert [row["caseId"] for row in report["errors"]] == [fixture["cases"][2]["evalCase"]["id"]]
    assert report["usage"] == {"inputTokens": 24, "outputTokens": 16, "cost": 2}
    assert not report["complete"]
    assert summary_lines(report)[-1] == "faithfulness: trials 3, unanimous 0.500 (1/2)"


@pytest.mark.parametrize("recipe_id", ["faithfulness", "preference"])
def test_concurrency_bounds_individual_calls_including_all_trials(recipe_id: str) -> None:
    fixture = fixture_of(recipe_id)

    async def run_at(concurrency: int) -> dict[str, Any]:
        active = 0
        peak = 0
        calls = 0

        async def reply(_request: ModelRequest) -> ModelReply:
            nonlocal active, peak, calls
            active += 1
            calls += 1
            peak = max(peak, active)
            await asyncio.sleep(0)
            active -= 1
            return reply_for(label="tie" if recipe_id == "preference" else True)

        model = from_function("fake:judge", reply)
        report = await calibrate_recipe(
            fixture, model, {}, Run("development", concurrency=concurrency, trials=3)
        )
        assert calls == report["n"] * 3 * recipe_of(recipe_id).calls
        assert peak == concurrency
        return report

    assert asyncio.run(run_at(4)) == asyncio.run(run_at(1))


def test_missing_cost_or_reasoning_usage_is_not_estimated() -> None:
    calls = 0

    def reply(_request: ModelRequest) -> ModelReply:
        nonlocal calls
        calls += 1
        usage = TokenUsage(input_tokens=3, output_tokens=2)
        if calls != 2:
            usage = replace(usage, cost=1, reasoning_tokens=1)
        return replace(reply_for(label=True), usage=usage)

    report = asyncio.run(
        calibrate_recipe(
            one_case("faithfulness"), fake_model(reply).model, {}, Run("development", trials=3)
        )
    )
    assert report["usage"] == {"inputTokens": 9, "outputTokens": 6}


@pytest.mark.parametrize(("saved", "current"), SHARED["freezeMismatches"])
def test_a_freeze_refuses_a_different_trial_count(tmp_path: Path, saved: int, current: int) -> None:
    fixtures = [item for item in LOADED if item["fixture"]["id"] == "faithfulness"]
    model = fake_model(lambda _request: reply_for(label=True))
    snapshot = asyncio.run(snapshot_of(fixtures, model.model, {}, saved))
    path = tmp_path / "freeze.json"
    freeze_snapshot(snapshot, "development", path)
    before = path.read_bytes()
    assert json.loads(before).get("trials") == (None if saved == 1 else saved)
    freeze_snapshot(asyncio.run(snapshot_of(fixtures, model.model, {}, saved)), "holdout", path)
    changed = asyncio.run(snapshot_of(fixtures, model.model, {}, current))
    assert changed["recipes"] == snapshot["recipes"]
    with pytest.raises(ValueError, match="do not tune on holdout"):
        freeze_snapshot(changed, "holdout", path)
    assert path.read_bytes() == before
    assert model.requests == []


def test_default_and_explicit_one_trial_keep_the_same_bytes_and_identities() -> None:
    fixtures = [item for item in LOADED if item["fixture"]["id"] == "faithfulness"]
    model = fake_model(lambda _request: reply_for(label=True))
    snapshot = asyncio.run(snapshot_of(fixtures, model.model, {}))
    explicit = asyncio.run(snapshot_of(fixtures, model.model, {}, 1))
    assert json.dumps(explicit) == json.dumps(snapshot)
    before = asyncio.run(calibrate_recipes(fixtures, model.model, snapshot, Run("development")))
    after = asyncio.run(
        calibrate_recipes(fixtures, model.model, explicit, Run("development", trials=1))
    )
    assert json.dumps(after) == json.dumps(before)
    assert "trials" not in after["reports"][0]
    assert "trialResults" not in after["reports"][0]
    assert summary_lines(after["reports"][0]) == summary_lines(before["reports"][0])


def test_a_programmatic_run_refuses_a_different_trial_count_before_calls() -> None:
    fixtures = [item for item in LOADED if item["fixture"]["id"] == "faithfulness"]
    model = fake_model(lambda _request: reply_for(label=True))
    snapshot = asyncio.run(snapshot_of(fixtures, model.model, {}, 3))
    with pytest.raises(ValueError, match="trials must match the frozen trial count"):
        asyncio.run(
            calibrate_recipes(fixtures, model.model, snapshot, Run("development", trials=5))
        )
    assert model.requests == []


@pytest.mark.parametrize("changed", [False, True])
def test_decisions_keep_trial_breakdowns_and_detect_a_changed_losing_trial_identity(
    *,
    changed: bool,
) -> None:
    calls = 0

    async def decide(request: DecisionRequest) -> DecisionReply:
        nonlocal calls
        trial = calls
        calls += 1
        answers: list[Any] = []
        for question in request.questions:
            assert question["kind"] == "yesNo"
            answers.append(
                {
                    "name": question["name"],
                    "kind": "yesNo",
                    "probability": 0.1 if trial == 0 else 0.9,
                }
            )
        return DecisionReply(
            "other-snapshot" if changed and trial == 0 else "snapshot",
            answers,
            usage=TokenUsage(input_tokens=3, output_tokens=2, cost=0.25),
        )

    client = from_decision_function("fake:decision", decide)
    report = asyncio.run(
        calibrate_recipe(one_case("faithfulness"), client, {}, Run("development", trials=3))
    )
    assert calls == 3
    assert report["trialResults"][0]["judgeLabels"] == [False, True, True]
    assert report["complete"] is not changed
    assert report["usage"] == {"inputTokens": 9, "outputTokens": 6, "cost": 0.75}
    if changed:
        assert "the judge changed between trials" in report["errors"][0]["message"]
        assert report["decisionResults"] == []
        assert report["trialAgreement"] == {"n": 0, "unanimous": 0, "rate": None}
        assert report["replyModels"] == ["other-snapshot", "snapshot"]
    else:
        result = report["decisionResults"][0]
        assert report["results"][0]["judgeLabel"] is True
        assert len(result["trials"]) == 3
        assert result["questions"] == result["trials"][1]["questions"]
        assert result["confidence"] == result["trials"][1]["confidence"]
        assert result["trials"][0]["questions"] != result["questions"]
        single = asyncio.run(
            calibrate_recipe(one_case("faithfulness"), client, {}, Run("development"))
        )
        assert report["judge"] == single["judge"]


@pytest.mark.parametrize("trials", SHARED["identityTrials"])
def test_the_judge_identity_matches_one_trial_at_every_calibration_trial_count(trials: int) -> None:
    settings = {"temperature": 0.25}
    for recipe_id in (
        "faithfulness",
        "context-sufficiency",
        "preference",
        "conversation-turn-faithfulness",
    ):
        recipe = recipe_of(recipe_id)
        fixture = one_case(recipe_id)
        label = recipe.labels[0] if recipe.labels else True
        script: dict[str, Any] = {"recipe": recipe_id, "labels": [label]}
        single = asyncio.run(
            calibrate_recipe(fixture, model_for(script).model, settings, Run("development"))
        )
        repeated = asyncio.run(
            calibrate_recipe(
                fixture,
                model_for({**script, "labels": [label] * trials}).model,
                settings,
                Run("development", trials=trials),
            )
        )
        assert single["judge"] is not None
        assert repeated["judge"] == single["judge"]
