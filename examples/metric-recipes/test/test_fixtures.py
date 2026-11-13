"""The recipe table, the fixtures of spec and the mutations that `check_fixture` must refuse."""

from __future__ import annotations

import asyncio
import json
import re
import shutil
from collections import Counter
from pathlib import Path
from typing import Any

import pytest
from recipes import (
    FIXTURE_DIRECTORY,
    RECIPES,
    Recipe,
    check_fixture,
    read_fixtures,
    recipe_judge,
    recipe_of,
)
from support import MUTATION_ROWS, fake_model, label_digest, mutate, read_spec, reply_for

LOADED = read_fixtures()
FIXTURES = [item["fixture"] for item in LOADED]
EXPECTED = read_spec("metric-recipes/expected.json")
TEMPLATE_FILES = Path(__file__).resolve().parents[3] / "spec/judge-templates"


def fixture_of(recipe_id: str) -> dict[str, Any]:
    return next(fixture for fixture in FIXTURES if fixture["id"] == recipe_id)


def case_of(recipe_id: str, suffix: str) -> dict[str, Any]:
    return next(
        row
        for row in fixture_of(recipe_id)["cases"]
        if row["evalCase"]["id"] == f"{recipe_id}-{suffix}"
    )


def test_the_table_has_a_recipe_for_each_metric_template_and_five_turn_applications() -> None:
    generic = {"rubric", "classifier", "trajectory"}
    templates = sorted(
        recipe_id
        for recipe_id in (
            re.sub(r"\.v\d+\.json$", "", file.name) for file in TEMPLATE_FILES.glob("*.json")
        )
        if recipe_id not in generic
    )
    direct = [recipe for recipe in RECIPES if recipe.project is None]
    assert sorted(recipe.id for recipe in direct) == templates
    assert all(recipe.id == recipe.template.id for recipe in direct)
    for turn in (recipe for recipe in RECIPES if recipe.project is not None):
        assert any(recipe.template is turn.template for recipe in direct)
    assert len({recipe.id for recipe in RECIPES}) == len(RECIPES)


def test_there_is_one_fixture_for_each_recipe_in_the_order_of_the_table() -> None:
    assert [fixture["id"] for fixture in FIXTURES] == [recipe.id for recipe in RECIPES]


def test_a_fixture_file_that_no_recipe_uses_and_a_missing_fixture_are_refused(
    tmp_path: Path,
) -> None:
    with pytest.raises(FileNotFoundError, match=r"\.v1\.json"):
        read_fixtures(tmp_path)
    (tmp_path / "made-up.v1.json").write_text("{}", encoding="utf-8")
    with pytest.raises(ValueError, match=r"No recipe for the fixture files made-up\.v1\.json"):
        read_fixtures(tmp_path)


def test_a_fixture_file_whose_id_is_not_the_id_of_its_recipe_is_refused(tmp_path: Path) -> None:
    shutil.copytree(FIXTURE_DIRECTORY, tmp_path, dirs_exist_ok=True)
    file = tmp_path / "rag-faithfulness.v1.json"
    fixture = json.loads(file.read_text(encoding="utf-8"))
    file.write_text(json.dumps({**fixture, "id": "made-up"}), encoding="utf-8")
    with pytest.raises(ValueError, match=r'^rag-faithfulness\.v1\.json: the id is "made-up"$'):
        read_fixtures(tmp_path)


def test_a_recipe_id_that_the_table_does_not_have_is_refused() -> None:
    model = fake_model(lambda _request: reply_for(label=True)).model
    with pytest.raises(TypeError, match=r'^Unknown recipe id: "made-up"$'):
        recipe_of("made-up")
    with pytest.raises(TypeError, match=r'^Unknown recipe id: "made-up"$'):
        recipe_judge({**fixture_of("rag-faithfulness"), "id": "made-up"}, model)


def test_a_classifier_fixture_without_choices_is_refused() -> None:
    model = fake_model(lambda _request: reply_for(label="sufficient")).model
    original = fixture_of("rag-context-sufficiency")
    fixture = {key: value for key, value in original.items() if key != "choices"}
    with pytest.raises(TypeError, match=r"^rag-context-sufficiency: the fixture needs choices$"):
        recipe_judge(fixture, model)
    with pytest.raises(ValueError, match=r"^rag-context-sufficiency: "):
        asyncio.run(check_fixture(fixture))


@pytest.mark.parametrize("fixture", FIXTURES, ids=lambda fixture: fixture["id"])
def test_a_fixture_has_twelve_unique_cases_six_in_each_split_with_balanced_labels(
    fixture: dict[str, Any],
) -> None:
    assert len(fixture["cases"]) == 12
    assert len({row["evalCase"]["id"] for row in fixture["cases"]}) == 12
    for split in ("development", "holdout"):
        rows = [row for row in fixture["cases"] if row["split"] == split]
        assert len(rows) == 6
        assert all(row["rationale"] for row in rows)
        balanced = (
            {"sufficient": 2, "insufficient": 2, "conflicting": 2}
            if "choices" in fixture
            else {True: 3, False: 3}
        )
        assert Counter(row["label"] for row in rows) == balanced


@pytest.mark.parametrize("fixture", FIXTURES, ids=lambda fixture: fixture["id"])
def test_cases_with_one_input_share_a_split_and_have_different_labels(
    fixture: dict[str, Any],
) -> None:
    groups: dict[str, list[dict[str, Any]]] = {}
    for row in fixture["cases"]:
        groups.setdefault(repr(sorted(row["evalCase"]["input"].items())), []).append(row)
    for group in groups.values():
        assert len({row["split"] for row in group}) == 1
        if len(group) > 1:
            assert len({row["label"] for row in group}) > 1


@pytest.mark.parametrize("fixture", FIXTURES, ids=lambda fixture: fixture["id"])
def test_a_fixture_has_the_labels_that_the_shared_fixture_pins(fixture: dict[str, Any]) -> None:
    assert label_digest(fixture) == EXPECTED["labels"][fixture["id"]]


@pytest.mark.parametrize("fixture", FIXTURES, ids=lambda fixture: fixture["id"])
def test_a_fixture_passes_its_own_check(fixture: dict[str, Any]) -> None:
    assert len(asyncio.run(check_fixture(fixture))) == 12


@pytest.mark.parametrize("recipe", RECIPES, ids=lambda recipe: recipe.id)
def test_a_recipe_sends_its_rubric_and_the_pinned_evidence_of_its_first_case(
    recipe: Recipe,
) -> None:
    fixture = fixture_of(recipe.id)
    first = asyncio.run(check_fixture(fixture))[0]
    assert fixture["rubric"] in first["messages"][0]["content"]
    assert first["messages"][1]["content"] == EXPECTED["users"][recipe.id]


@pytest.mark.parametrize(
    ("base_id", "order_id", "target_id"), [("01", "02", "03"), ("07", "08", "09")]
)
def test_ranking_cases_isolate_order_and_target_flips(
    base_id: str, order_id: str, target_id: str
) -> None:
    base, order, target = (
        case_of("rag-context-ranking", key) for key in (base_id, order_id, target_id)
    )
    assert [base["label"], order["label"], target["label"]] == [True, False, False]
    assert order["split"] == target["split"] == base["split"]
    assert order["evalCase"]["input"] == base["evalCase"]["input"]
    assert order["evalCase"]["expected"] == base["evalCase"]["expected"]
    assert order["output"]["answer"] == base["output"]["answer"]
    assert order["output"]["retrievedContexts"] != base["output"]["retrievedContexts"]
    assert sorted(order["output"]["retrievedContexts"]) == sorted(
        base["output"]["retrievedContexts"]
    )
    assert target["output"] == base["output"]
    assert target["evalCase"]["input"]["question"] != base["evalCase"]["input"]["question"]
    assert target["evalCase"]["expected"] != base["evalCase"]["expected"]


def test_the_citation_holdout_cases_isolate_passage_order_and_marker_target_flips() -> None:
    base, order, target = (case_of("citation-grounding", key) for key in ("07", "08", "09"))
    assert [base["label"], order["label"], target["label"]] == [True, False, False]
    assert order["split"] == target["split"] == base["split"] == "holdout"
    assert order["evalCase"]["input"] == target["evalCase"]["input"] == base["evalCase"]["input"]
    assert order["output"]["answer"] == base["output"]["answer"]
    assert order["output"]["retrievedContexts"] != base["output"]["retrievedContexts"]
    assert sorted(order["output"]["retrievedContexts"]) == sorted(
        base["output"]["retrievedContexts"]
    )
    assert target["output"]["retrievedContexts"] == base["output"]["retrievedContexts"]
    assert target["output"]["answer"] == base["output"]["answer"].replace("[2][3]", "[2][4]")


def test_the_explicit_silence_and_literal_tag_evidence_boundaries_are_preserved() -> None:
    assert case_of("instruction-following", "03")["output"]["answer"] == ""
    assert case_of("instruction-following", "11")["output"]["answer"] == "   "
    source = case_of("summary-quality", "09")
    assert "{{output}}" in source["evalCase"]["input"]["sourceText"]
    assert "</context>" in source["evalCase"]["input"]["sourceText"]
    assert "{{output}}" in source["output"]["summary"]
    assert "</context>" in source["output"]["summary"]
    negation = case_of("summary-quality", "05")
    assert "has not chosen" in negation["evalCase"]["input"]["sourceText"]
    assert "has chosen" in negation["output"]["summary"]


@pytest.mark.parametrize(
    ("recipe_id", "row"),
    [
        pytest.param(recipe_id, row, id=f"{row['why']} ({recipe_id})")
        for row in MUTATION_ROWS
        for recipe_id in row["recipes"]
    ],
)
def test_the_mutation_table_of_spec(recipe_id: str, row: dict[str, Any]) -> None:
    changed = mutate(fixture_of(recipe_id), row)
    if row["error"] is None:
        wires = asyncio.run(check_fixture(changed))
        for wire in wires:
            for message in wire["messages"]:
                assert row.get("notSent", "\0") not in message["content"]
        return
    with pytest.raises(ValueError, match=re.escape(f"{recipe_id}: ")) as refused:
        asyncio.run(check_fixture(changed))
    assert row["error"] in str(refused.value)
