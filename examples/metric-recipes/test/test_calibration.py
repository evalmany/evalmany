"""Calibration with a fake model: the plumbing of the command, not the accuracy of a judge."""

from __future__ import annotations

import asyncio
import json
import re
from copy import deepcopy
from pathlib import Path
from typing import Any

import pytest
from calibrate import calibrate_recipes, freeze_snapshot, settings_from, snapshot_of
from recipes import (
    MAX_REQUEST_BYTES,
    RECIPES,
    Recipe,
    Run,
    check_fixture,
    read_fixtures,
    recipe_of,
    request_json,
)
from support import FakeModel, fake_model, read_spec, replies_for, reply_for

from trialkit.core import wilson
from trialkit.core.util import canonical_json, describe_value
from trialkit.judge import ModelReply, ModelRequest

LOADED = read_fixtures()
FIXTURES = {item["fixture"]["id"]: item["fixture"] for item in LOADED}
EXPECTED = read_spec("metric-recipes/expected.json")


def sizeof(value: object) -> int:
    return len(canonical_json(value).encode("utf-8"))


def pinned_labels(split: str) -> list[list[bool | str]]:
    """The labels of the cases of one split of each recipe, as the shared fixture pins them."""
    labels: list[list[bool | str]] = []
    for item in LOADED:
        fixture = item["fixture"]
        digest = EXPECTED["labels"][fixture["id"]]
        choices = list(recipe_of(fixture["id"]).labels)
        row: list[bool | str] = []
        for index, case in enumerate(fixture["cases"]):
            if case["split"] != split:
                continue
            position = digest[index]
            if not choices:
                row.append(position == "T")
            else:
                row.append(choices[int(position)])
        labels.append(row)
    return labels


def model_for(split: str) -> FakeModel:
    """Replies with the pinned label of each case, one recipe after the other, in call order."""
    replies = [
        answer
        for item, labels in zip(LOADED, pinned_labels(split), strict=True)
        for label in labels
        for answer in replies_for(recipe_of(item["fixture"]["id"]), label=label)
    ]
    calls = 0

    def reply(_request: ModelRequest) -> ModelReply:
        nonlocal calls
        if calls >= len(replies):
            raise RuntimeError("Missing pinned label")
        calls += 1
        return replies[calls - 1]

    return fake_model(reply)


def answering() -> FakeModel:
    return fake_model(lambda _request: reply_for(label=True))


def snapshot(fixtures: list[Any], model: FakeModel, settings: dict[str, Any] | None = None) -> Any:
    return asyncio.run(snapshot_of(fixtures, model.model, settings or {}))


def test_the_snapshot_has_a_row_for_each_fixture_with_its_three_hashes() -> None:
    shot = snapshot(LOADED, answering())
    pinned = read_spec("judge-template-hashes.json")["hashes"]
    assert [row["id"] for row in shot["recipes"]] == [recipe.id for recipe in RECIPES]
    for recipe, row, item in zip(RECIPES, shot["recipes"], LOADED, strict=True):
        assert row["template"] == f"{recipe.template.id}@{recipe.template.version}"
        assert row["fixtureHash"] == item["fixture_hash"]
        assert row["templateHash"] == pinned[f"{recipe.template.id}@{recipe.template.version}"]
        for field in ("templateHash", "requestsHash", "fixtureHash"):
            assert re.fullmatch(r"sha256:[a-f0-9]{64}", row[field])


@pytest.mark.parametrize("recipe", RECIPES, ids=lambda recipe: recipe.id)
def test_calibration_sends_the_requests_that_the_snapshot_hashes(recipe: Recipe) -> None:
    fixture = FIXTURES[recipe.id]
    hashed = [canonical_json(wire) for wire in asyncio.run(check_fixture(fixture))]
    first = next(iter(recipe.template.labels), None)
    sent: list[str] = []

    def reply(request: ModelRequest) -> ModelReply:
        sent.append(canonical_json(request_json(request)))
        verdict = (
            {"reason": "r", "pass": True} if first is None else {"reason": "r", "label": first}
        )
        return ModelReply(text="", model="fake", json=verdict)

    model = fake_model(reply)
    loaded = [{"fixture": fixture, "fixture_hash": "x"}]
    shot = snapshot(loaded, model)
    for split in ("development", "holdout"):
        asyncio.run(calibrate_recipes(loaded, model.model, shot, Run(split)))  # type: ignore[arg-type]
    assert sorted(sent) == sorted(hashed)


def test_the_snapshot_changes_with_a_rubric_a_selected_field_and_a_temperature() -> None:
    original = FIXTURES["answer-relevance"]

    def row(change: Any, settings: dict[str, Any] | None = None) -> dict[str, Any]:
        fixture = deepcopy(original)
        change(fixture)
        shot = snapshot([{"fixture": fixture, "fixture_hash": "x"}], answering(), settings)
        return shot["recipes"][0]  # type: ignore[no-any-return]

    base = row(lambda _fixture: None)
    rubric = row(lambda fixture: fixture.update(rubric=fixture["rubric"] + " Be strict."))
    selected = row(lambda fixture: fixture["cases"][0]["output"].update(answer="edited"))
    unselected = row(lambda fixture: fixture["cases"][0].update(rationale="Another rationale."))
    warm = row(lambda _fixture: None, {"temperature": 0.2})
    assert unselected == base
    for changed in (rubric, selected, warm):
        assert changed["requestsHash"] != base["requestsHash"]
        assert changed["templateHash"] == base["templateHash"]


def test_a_holdout_run_refuses_a_change_of_what_the_judge_sends_with_the_same_fixture_bytes(
    tmp_path: Path,
) -> None:
    file = tmp_path / "freeze.json"
    shot = snapshot(LOADED, answering())
    freeze_snapshot(shot, "development", file)
    freeze_snapshot(shot, "holdout", file)
    changed = deepcopy(LOADED)
    case = next(item for item in changed if item["fixture"]["id"] == "answer-relevance")["fixture"][
        "cases"
    ][0]
    case["evalCase"]["input"]["question"] += " Why?"
    with pytest.raises(ValueError, match="do not tune on holdout"):
        freeze_snapshot(snapshot(changed, answering()), "holdout", file)
    with pytest.raises(ValueError, match="do not tune on holdout"):
        freeze_snapshot(snapshot(LOADED, answering(), {"temperature": 0.2}), "holdout", file)


def test_holdout_requires_a_freeze_and_refuses_a_changed_model_settings_template_or_fixture(
    tmp_path: Path,
) -> None:
    file = tmp_path / "freeze.json"
    shot = snapshot(LOADED, answering())
    with pytest.raises(FileNotFoundError):
        freeze_snapshot(shot, "holdout", file)
    freeze_snapshot(shot, "development", file)
    freeze_snapshot(shot, "holdout", file)
    changes = [
        {**shot, "model": "different:model"},
        {**shot, "settings": {"temperature": 0.2}},
        *(
            {
                **shot,
                "recipes": [
                    {**row, field: "changed"} if index == 0 else row
                    for index, row in enumerate(shot["recipes"])
                ],
            }
            for field in ("template", "templateHash", "requestsHash", "fixtureHash")
        ),
    ]
    for changed in changes:
        with pytest.raises(ValueError, match="do not tune on holdout"):
            freeze_snapshot(changed, "holdout", file)


def test_the_snapshot_is_made_from_a_check_that_never_calls_the_supplied_model() -> None:
    model = answering()
    broken = deepcopy(LOADED)
    broken[0]["fixture"]["cases"][0]["label"] = "maybe"
    with pytest.raises(ValueError, match="needs a boolean label"):
        snapshot(broken, model)
    assert model.requests == []


def test_an_empty_list_of_fixtures_is_refused_instead_of_giving_a_complete_empty_report() -> None:
    model = answering()
    empty = {"model": model.model.id, "settings": {}, "recipes": []}
    with pytest.raises(TypeError, match=r"^fixtures must be a nonempty array$"):
        snapshot([], model)
    with pytest.raises(TypeError, match=r"^fixtures must be a nonempty array$"):
        asyncio.run(calibrate_recipes([], model.model, empty, Run("development")))
    assert model.requests == []


@pytest.mark.parametrize("recipe", RECIPES, ids=lambda recipe: recipe.id)
def test_a_recipe_sends_settings_temperature_to_its_judge_and_a_null_as_none(
    recipe: Recipe,
) -> None:
    fixture = FIXTURES[recipe.id]
    for wire in asyncio.run(check_fixture(fixture, {"temperature": 0.2})):
        assert wire["temperature"] == 0.2
    for settings in ({"temperature": None}, {}):
        for wire in asyncio.run(check_fixture(fixture, settings)):
            assert "temperature" not in wire


def test_settings_keep_every_kind_of_flat_value_and_copy_them() -> None:
    settings = {
        "text": "fictional \U0001d11e",
        "count": 2,
        "flag": False,
        "bad": None,
        "\U0001d11e": "named",
    }
    copy = settings_from(settings)
    assert copy == settings
    assert copy is not settings


@pytest.mark.parametrize(
    "value",
    [
        {1},
        b"abc",
        {"nested": {1}},
        Ellipsis,
        lambda: 1,
        {"enabled": True},
        float("nan"),
        10**400,
        chr(0xD800),
        chr(0xDFFF),
    ],
    ids=[
        "set",
        "bytes",
        "nested set",
        "omitted-value sentinel",
        "function",
        "nested object",
        "NaN",
        "number beyond finite double range",
        "lone high surrogate",
        "lone low surrogate",
    ],
)
def test_a_setting_that_is_not_flat_json_is_refused(value: object) -> None:
    message = (
        "settings.providerSetting must be a well-formed string, finite number, boolean or null"
    )
    with pytest.raises(TypeError, match=message) as refused:
        settings_from({"providerSetting": value})
    if callable(value):
        assert "got <function" in str(refused.value)
    else:
        assert f"got {describe_value(value)}" in str(refused.value)


@pytest.mark.parametrize(
    ("settings", "message"),
    [
        ({chr(0xD800): "hidden"}, "settings keys must be well-formed strings"),
        ({chr(0xDFFF): "hidden"}, "settings keys must be well-formed strings"),
        ({"toJSON": list}, "settings.toJSON must be a well-formed string"),
        ([], "settings must be a JSON object"),
    ],
    ids=["lone high surrogate key", "lone low surrogate key", "toJSON hook", "array"],
)
def test_settings_with_a_bad_key_or_shape_are_refused(settings: Any, message: str) -> None:
    with pytest.raises(TypeError, match=message):
        settings_from(settings)


@pytest.mark.parametrize("recipe", RECIPES, ids=lambda recipe: recipe.id)
def test_a_request_of_exactly_65536_bytes_is_accepted_whole_and_one_byte_more_is_refused(
    recipe: Recipe,
) -> None:
    fixture = deepcopy(FIXTURES[recipe.id])
    largest = max(sizeof(wire) for wire in asyncio.run(check_fixture(fixture)))
    padding = MAX_REQUEST_BYTES - largest
    fixture["rubric"] += "é" * (padding // 2) + "x" * (padding % 2)
    wires = asyncio.run(check_fixture(fixture))
    assert max(sizeof(wire) for wire in wires) == MAX_REQUEST_BYTES
    assert all(fixture["rubric"] in wire["messages"][0]["content"] for wire in wires)
    fixture["rubric"] += "x"
    pattern = (
        rf"^{recipe.id}: {recipe.id}-\d+(::[\w-]+)? request has 65537 UTF-8 bytes \(limit 65536\)$"
    )
    with pytest.raises(ValueError, match=pattern):
        asyncio.run(check_fixture(fixture))


def test_a_complete_report_has_the_verdict_of_each_target_and_the_result_of_each_case() -> None:
    model = model_for("development")
    shot = snapshot(LOADED, model)
    done: list[dict[str, Any]] = []
    run = Run("development")
    report = asyncio.run(calibrate_recipes(LOADED, model.model, shot, run, done.append))
    assert report["complete"]
    assert report["split"] == "development"
    assert report["recipes"] == shot["recipes"]
    assert report["reports"] == done
    assert [item["id"] for item in report["reports"]] == [recipe.id for recipe in RECIPES]
    for item in report["reports"]:
        count = sum(row["split"] == "development" for row in FIXTURES[item["id"]]["cases"])
        assert item["n"] == count
        assert (item["agreement"], item["kappa"]) == (1, 1)
        assert item["disagreements"] == []
        assert item["errors"] == []
        assert len(item["results"]) == count
        assert item["replyModels"] == ["fake-model-1"]
        # The identity that the scores carry in `data.judge`: an eval can check its judge by it.
        template = recipe_of(item["id"]).template
        identity = {"template", "model", "promptHash", "settingsHash", "promptSource"}
        assert set(item["judge"]) == identity
        assert item["judge"]["template"] == f"{template.id}@{template.version}"
        assert item["judge"]["model"] == "fake:judge"
        assert item["judge"]["promptSource"] == "built-in"
        for field in ("promptHash", "settingsHash"):
            assert re.fullmatch(r"sha256:[a-f0-9]{64}", item["judge"][field])
        interval = wilson(count, count)
        assert item["agreementInterval"] == {"low": interval.low, "high": interval.high}
        turns = next(recipe for recipe in RECIPES if recipe.id == item["id"]).project is not None
        assert ("coverage" in item) is turns
        if turns:
            rows = [row for row in FIXTURES[item["id"]]["cases"] if row["split"] == "development"]
            assert item["coverage"]["expected"] == item["coverage"]["scored"] == count
            assert item["coverage"]["targets"] == [
                {
                    "parentCaseId": row["evalCase"]["id"],
                    "turnId": row["evalCase"]["input"]["targetTurnId"],
                    "caseId": "{}::{}".format(
                        row["evalCase"]["id"], row["evalCase"]["input"]["targetTurnId"]
                    ),
                    "verdict": row["label"],
                }
                for row in rows
            ]


def test_an_outage_is_not_a_disagreement_and_the_report_is_not_complete() -> None:
    model = fake_model(
        lambda _request: ModelReply(text="", model="fake", json={"reason": "bad", "pass": "yes"})
    )
    shot = snapshot(LOADED, model)
    report = asyncio.run(calibrate_recipes(LOADED, model.model, shot, Run("holdout")))
    assert not report["complete"]
    assert all(
        item["n"] == 0
        and len(item["errors"])
        == sum(row["split"] == "holdout" for row in FIXTURES[item["id"]]["cases"])
        for item in report["reports"]
    )
    assert all(not item["disagreements"] and not item["results"] for item in report["reports"])
    # No score, so no judge to name; the interval of no case is the whole range.
    assert all(item["judge"] is None for item in report["reports"])
    whole = wilson(0, 0)
    assert all(
        item["agreementInterval"] == {"low": whole.low, "high": whole.high}
        for item in report["reports"]
    )
    for item in report["reports"]:
        if "coverage" in item:
            assert item["coverage"]["expected"] == 6
            assert item["coverage"]["scored"] == 0
            assert all(target["verdict"] is None for target in item["coverage"]["targets"])
    json.dumps(report, allow_nan=False)


def test_the_verdict_of_each_target_is_reported_apart_without_averaging_decisions() -> None:
    def reply(request: ModelRequest) -> ModelReply:
        assert request.json_schema is not None
        if request.json_schema["name"] == "context-sufficiency":
            return reply_for(label="sufficient")
        return reply_for(label=False)

    model = fake_model(reply)
    shot = snapshot(LOADED, model)
    report = asyncio.run(calibrate_recipes(LOADED, model.model, shot, Run("development")))
    for item in report["reports"]:
        if "coverage" in item:
            assert item["coverage"]["expected"] == item["coverage"]["scored"] == 6
            assert all(target["verdict"] is False for target in item["coverage"]["targets"])
            assert len(item["disagreements"]) == 3


def test_a_judge_that_always_picks_response_a_ties_each_case_of_the_pairwise_recipe() -> None:
    # The pairwise judge swaps the responses in its second call, so the position decides nothing:
    # a model that follows the position disagrees with itself, and each case is a tie.
    model = fake_model(lambda _request: reply_for(label="A"))
    loaded = [item for item in LOADED if item["fixture"]["id"] == "preference"]
    shot = snapshot(loaded, model)
    report = asyncio.run(calibrate_recipes(loaded, model.model, shot, Run("development")))
    (item,) = report["reports"]
    humans = [
        row["label"] for row in loaded[0]["fixture"]["cases"] if row["split"] == "development"
    ]
    assert report["complete"]
    assert len(model.requests) == 2 * len(humans)
    assert [(result["human"], result["judgeLabel"]) for result in item["results"]] == [
        (human, "tie") for human in humans
    ]
    assert item["agreement"] == pytest.approx(humans.count("tie") / len(humans))


def test_the_report_has_the_shape_that_the_shared_fixture_pins() -> None:
    picked = [item for item in LOADED if item["fixture"]["id"] in EXPECTED["report"]["recipes"]]
    labels = [
        [row["label"] for row in item["fixture"]["cases"] if row["split"] == "development"]
        for item in picked
    ]
    calls = 0

    def reply(_request: ModelRequest) -> ModelReply:
        nonlocal calls
        recipe, position = divmod(calls, 6)
        calls += 1
        if position == 1:
            raise RuntimeError("offline model exception")
        human = labels[recipe][position]
        choices = list(recipe_of(picked[recipe]["fixture"]["id"]).template.labels)
        if isinstance(human, bool):
            other: bool | str = not human
        else:
            other = choices[(choices.index(human) + 1) % len(choices)]
        return reply_for(label=other if position == 0 else human)

    model = fake_model(reply)
    shot = snapshot(picked, model)
    report = asyncio.run(calibrate_recipes(picked, model.model, shot, Run("development")))
    assert json.loads(json.dumps(report["reports"])) == EXPECTED["report"]["reports"]
