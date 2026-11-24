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
    cases_per_split,
    check_fixture,
    read_fixtures,
    recipe_judge,
    recipe_of,
)
from support import (
    MUTATION_ROWS,
    NON_OBJECTS,
    fake_model,
    label_digest,
    mutate,
    read_spec,
    reply_for,
)

from trialkit.core import EvalCase
from trialkit.judge import LabeledOutput, calibrate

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


def test_the_table_has_a_recipe_of_its_own_for_each_metric_template_and_applies_others() -> None:
    generic = {
        "rubric",
        "classifier",
        "trajectory",
        "dag-choice",
        "dag-verdict",
        "steps",
        "conversation-steps",
    }
    templates = sorted(
        recipe_id
        for recipe_id in (
            re.sub(r"\.v\d+\.json$", "", file.name) for file in TEMPLATE_FILES.glob("*.json")
        )
        if recipe_id not in generic
    )
    own = [recipe for recipe in RECIPES if recipe.id == recipe.template.id]
    assert sorted(recipe.id for recipe in own) == templates
    for other in (recipe for recipe in RECIPES if recipe.id != recipe.template.id):
        assert any(recipe.template is other.template for recipe in own)
    assert len({recipe.id for recipe in RECIPES}) == len(RECIPES)


def test_there_is_one_fixture_for_each_recipe_in_the_order_of_the_table() -> None:
    assert [fixture["id"] for fixture in FIXTURES] == [recipe.id for recipe in RECIPES]


def test_a_fixture_file_that_no_recipe_uses_and_a_folder_with_no_fixture_file_are_refused(
    tmp_path: Path,
) -> None:
    with pytest.raises(ValueError, match=r"^Found no fixture file$"):
        read_fixtures(tmp_path)
    (tmp_path / "made-up.v1.json").write_text("{}", encoding="utf-8")
    with pytest.raises(ValueError, match=r"No recipe for the fixture files made-up\.v1\.json"):
        read_fixtures(tmp_path)


def test_a_fixture_file_whose_id_is_not_the_id_of_its_recipe_is_refused(tmp_path: Path) -> None:
    shutil.copytree(FIXTURE_DIRECTORY, tmp_path, dirs_exist_ok=True)
    file = tmp_path / "faithfulness.v1.json"
    fixture = json.loads(file.read_text(encoding="utf-8"))
    file.write_text(json.dumps({**fixture, "id": "made-up"}), encoding="utf-8")
    with pytest.raises(ValueError, match=r'^faithfulness\.v1\.json: the id is "made-up"$'):
        read_fixtures(tmp_path)


def test_a_recipe_id_that_the_table_does_not_have_is_refused() -> None:
    model = fake_model(lambda _request: reply_for(label=True)).model
    with pytest.raises(TypeError, match=r'^Unknown recipe id: "made-up"$'):
        recipe_of("made-up")
    with pytest.raises(TypeError, match=r'^Unknown recipe id: "made-up"$'):
        recipe_judge({**fixture_of("faithfulness"), "id": "made-up"}, model)


@pytest.mark.parametrize("recipe", RECIPES, ids=lambda recipe: recipe.id)
def test_a_recipe_makes_a_judge_that_grades_with_its_template(recipe: Recipe) -> None:
    model = fake_model(lambda _request: reply_for(label=True)).model
    judge = recipe_judge(fixture_of(recipe.id), model)
    assert judge.version == f"{recipe.template.id}@{recipe.template.version}"


@pytest.mark.parametrize("fixture", FIXTURES, ids=lambda fixture: fixture["id"])
def test_a_fixture_has_unique_cases_with_balanced_labels(fixture: dict[str, Any]) -> None:
    labels = recipe_of(fixture["id"]).labels
    count = cases_per_split(fixture["id"])
    each = count // len(labels) if labels else count // 2
    assert len(fixture["cases"]) == count * 2
    assert len({row["evalCase"]["id"] for row in fixture["cases"]}) == count * 2
    balanced = dict.fromkeys(labels, each) if labels else {True: each, False: each}
    for split in ("development", "holdout"):
        rows = [row for row in fixture["cases"] if row["split"] == split]
        assert len(rows) == count
        assert all(row["rationale"] for row in rows)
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
    assert (
        len(asyncio.run(check_fixture(fixture)))
        == len(fixture["cases"]) * recipe_of(fixture["id"]).calls
    )


@pytest.mark.parametrize("recipe", RECIPES, ids=lambda recipe: recipe.id)
def test_a_recipe_sends_its_rubric_and_the_pinned_evidence_of_its_first_case(
    recipe: Recipe,
) -> None:
    fixture = fixture_of(recipe.id)
    first = asyncio.run(check_fixture(fixture))[0]
    assert fixture["rubric"] in first["messages"][0]["content"]
    assert first["messages"][1]["content"] == EXPECTED["users"][recipe.id]


def test_the_pairwise_recipe_asks_twice_for_each_case_with_the_responses_swapped() -> None:
    recipe = recipe_of("preference")
    # The labels of the template name a position, and the human labels name a side.
    assert list(recipe.template.labels) == ["A", "B", "tie"]
    assert (recipe.labels, recipe.calls) == (("candidate", "baseline", "tie"), 2)
    fixture = fixture_of("preference")
    wires = asyncio.run(check_fixture(fixture))
    assert len(wires) == 2 * len(fixture["cases"])
    for index, row in enumerate(fixture["cases"]):
        baseline, candidate = row["output"]["baseline"], row["output"]["candidate"]
        pair = wires[2 * index : 2 * index + 2]
        first, second = (wire["messages"][1]["content"] for wire in pair)
        assert f"<responseA>\n{baseline}\n</responseA>" in first
        assert f"<responseB>\n{candidate}\n</responseB>" in first
        assert f"<responseA>\n{candidate}\n</responseA>" in second
        assert f"<responseB>\n{baseline}\n</responseB>" in second


@pytest.mark.parametrize(
    ("base_id", "order_id", "target_id"), [("01", "02", "03"), ("07", "08", "09")]
)
def test_ranking_cases_isolate_order_and_target_flips(
    base_id: str, order_id: str, target_id: str
) -> None:
    base, order, target = (
        case_of("context-ranking", key) for key in (base_id, order_id, target_id)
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


@pytest.mark.parametrize("value", NON_OBJECTS, ids=repr)
@pytest.mark.parametrize(
    "recipe", [recipe for recipe in RECIPES if recipe.project is None], ids=lambda recipe: recipe.id
)
def test_an_input_that_is_no_object_is_misuse_when_nobody_checked_the_fixture(
    recipe: Recipe, value: object
) -> None:
    # `check_fixture` refuses such an input with the recipe and the case in the message. A caller of
    # `calibrate_recipes` on fixtures that nobody checked reaches the pickers instead. They refuse
    # it as misuse in the same words, before the judge reads a field or calls the model.
    fake = fake_model(lambda _request: reply_for(label=True))
    # The reference is there for ranking and coverage, which ask for it before they read the input.
    expected = {
        "referenceAnswer": "REFERENCE",
        **fixture_of(recipe.id)["cases"][0]["evalCase"].get("expected", {}),
    }
    case = EvalCase("no-fields", value, expected)
    judge = recipe_judge(fixture_of(recipe.id), fake.model)
    report = asyncio.run(calibrate(judge, [LabeledOutput(case, {}, label=True)]))
    assert report.n == 0
    assert [(error.case_id, error.message) for error in report.errors] == [
        ("no-fields", "input must be an object")
    ]
    assert fake.requests == []


@pytest.mark.parametrize("recipe_id", ["mcp-use", "mcp-turn-use", "mcp-task-completion"])
def test_mcp_recipes_select_explicit_menus_calls_and_no_private_reference(recipe_id: str) -> None:
    fixture = fixture_of(recipe_id)
    first = fixture["cases"][0]
    wires = asyncio.run(check_fixture(fixture))
    prompt = wires[0]["messages"][1]["content"]
    evidence = json.loads(prompt.split("<mcp>\n")[1].split("\n</mcp>")[0])
    assert evidence["servers"] == first["evalCase"]["input"]["servers"]
    expected_calls = first["output"]["calls"]
    if recipe_id == "mcp-turn-use":
        expected_calls = [call for call in expected_calls if call["turnId"] != "a3"]
    assert evidence["calls"] == expected_calls
    for wire in wires:
        for message in wire["messages"]:
            assert "PRIVATE REFERENCE MUST NOT BE SENT" not in message["content"]
    if recipe_id == "mcp-turn-use":
        assert [call["id"] for call in evidence["calls"]] == ["read-p7", "reserve-p7"]
        assert '<target>\n"a2"\n</target>' in prompt
        assert "FUTURE_TASK_ONLY" not in prompt
        assert "FUTURE_ANSWER_ONLY" not in prompt
        assert "future-wrong-call" not in prompt
