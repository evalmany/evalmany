"""The rules of a fixture with the marker `real`, the folders that hold such fixtures, and the cases
of the pilot. The fixtures here are invented text: no dataset, no model call.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import shutil
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any

import pytest
from recipes import (
    FIXTURE_DIRECTORY,
    PILOT_CASES,
    PILOT_RECIPES,
    LoadedRecipe,
    check_fixture,
    pilot_cases,
    pilot_fixtures,
    read_fixture_folders,
    read_fixtures,
    recipe_of,
)
from support import real_fixture

Fixture = dict[str, Any]


def case_at(fixture: Fixture, split: str, index: int) -> dict[str, Any]:
    """The case at `index` among the cases of one split."""
    rows: list[dict[str, Any]] = [row for row in fixture["cases"] if row["split"] == split]
    return rows[index]


def drop_one(fixture: Fixture, split: str) -> None:
    """Remove the first case of a split."""
    fixture["cases"].remove(case_at(fixture, split, 0))


def write_fixture_file(folder: Path, fixture: Fixture) -> str:
    """Write a fixture as its recipe names the file; return the bytes that it wrote."""
    text = json.dumps(fixture, indent=2) + "\n"
    name = f"{fixture['id']}.v{recipe_of(fixture['id']).template.version}.json"
    (folder / name).write_bytes(text.encode("utf-8"))
    return text


def sha256(text: str) -> str:
    return "sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()


def requests_of(fixture: Fixture) -> int:
    return len(asyncio.run(check_fixture(fixture)))


@pytest.mark.parametrize("recipe_id", ["faithfulness", "context-sufficiency", "answer-relevance"])
def test_a_real_fixture_with_30_cases_in_each_split_sends_one_request_for_each_case(
    recipe_id: str,
) -> None:
    assert requests_of(real_fixture(recipe_id)) == 60 * recipe_of(recipe_id).calls


def test_a_real_fixture_has_no_rule_for_the_number_of_cases_beyond_20_or_the_share_of_a_label() -> (
    None
):
    # 20 is the least, and a split may have more.
    assert requests_of(real_fixture("faithfulness", per_split=20)) == 40
    # 40 cases of which 30 are passes: neither the six nor the three and three of a shipped fixture.
    assert requests_of(real_fixture("faithfulness", per_split=40, label_at=lambda i: i < 30)) == 80
    # A recipe with three labels, in a split that has two of them.
    two = real_fixture(
        "context-sufficiency", label_at=lambda i: "sufficient" if i < 25 else "insufficient"
    )
    assert requests_of(two) == 60


def test_a_fixture_without_the_marker_keeps_the_rules_of_a_shipped_fixture() -> None:
    unmarked = real_fixture("faithfulness")
    del unmarked["real"]
    with pytest.raises(ValueError, match="faithfulness: expected 6 development cases"):
        asyncio.run(check_fixture(unmarked))
    assert requests_of(real_fixture("faithfulness")) == 60


def _set_marker(*, value: object) -> Callable[[Fixture], None]:
    def change(fixture: Fixture) -> None:
        fixture["real"] = value

    return change


def _set(split: str, index: int, key: str, value: object) -> Callable[[Fixture], None]:
    def change(fixture: Fixture) -> None:
        case_at(fixture, split, index)[key] = value

    return change


def _set_metadata(split: str, index: int, key: str, value: object) -> Callable[[Fixture], None]:
    def change(fixture: Fixture) -> None:
        case_at(fixture, split, index)["evalCase"]["metadata"][key] = value

    return change


def _delete_metadata(split: str, index: int, key: str | None) -> Callable[[Fixture], None]:
    def change(fixture: Fixture) -> None:
        evidence = case_at(fixture, split, index)["evalCase"]
        if key is None:
            del evidence["metadata"]
        else:
            del evidence["metadata"][key]

    return change


def _all_labels(split: str, *, label: bool) -> Callable[[Fixture], None]:
    def change(fixture: Fixture) -> None:
        for row in fixture["cases"]:
            if row["split"] == split:
                row["label"] = label

    return change


def _drop(split: str) -> Callable[[Fixture], None]:
    def change(fixture: Fixture) -> None:
        drop_one(fixture, split)

    return change


def _share_group(fixture: Fixture) -> None:
    group = case_at(fixture, "development", 0)["evalCase"]["metadata"]["group"]
    case_at(fixture, "holdout", 0)["evalCase"]["metadata"]["group"] = group


def _long_answer(fixture: Fixture) -> None:
    case_at(fixture, "holdout", 6)["output"]["answer"] = "x" * 70_000


def _metadata_a_list(fixture: Fixture) -> None:
    case_at(fixture, "holdout", 2)["evalCase"]["metadata"] = ["dataset"]


_KEYS = ("dataset", "revision", "license", "attribution", "group", "mapping")
REFUSALS: list[tuple[str, Callable[[Fixture], None], str]] = [
    (
        "the marker is false",
        _set_marker(value=False),
        "faithfulness: real must be true or absent, got false",
    ),
    (
        "the marker is null",
        _set_marker(value=None),
        "faithfulness: real must be true or absent, got null",
    ),
    ("the marker is 1", _set_marker(value=1), "faithfulness: real must be true or absent, got 1"),
    ("the marker is the text true", _set_marker(value="true"), 'got "true"'),
    (
        "a case has a split that is no split",
        _set("development", 0, "split", "dev"),
        "faithfulness: faithfulness-development-0 split must be "
        '"development" or "holdout", got "dev"',
    ),
    (
        "the development split has 19 cases",
        _drop("development"),
        "faithfulness: expected at least 20 development cases, got 19",
    ),
    (
        "the holdout split has 19 cases",
        _drop("holdout"),
        "faithfulness: expected at least 20 holdout cases, got 19",
    ),
    (
        "the development split has one human label",
        _all_labels("development", label=True),
        "faithfulness: the development cases need at least two different human labels",
    ),
    (
        "the holdout split has one human label",
        _all_labels("holdout", label=False),
        "faithfulness: the holdout cases need at least two different human labels",
    ),
    (
        "a case has no metadata",
        _delete_metadata("development", 3, None),
        "faithfulness: faithfulness-development-3 metadata must be an object",
    ),
    (
        "the metadata is a list",
        _metadata_a_list,
        "faithfulness: faithfulness-holdout-2 metadata must be an object",
    ),
    *(
        row
        for key in _KEYS
        for row in (
            (
                f"the metadata lacks {key}",
                _delete_metadata("development", 1, key),
                "faithfulness: faithfulness-development-1 "
                f"metadata.{key} must be a nonblank string",
            ),
            (
                f"{key} is blank",
                _set_metadata("holdout", 1, key, " \t"),
                f"faithfulness: faithfulness-holdout-1 metadata.{key} must be a nonblank string",
            ),
            (
                f"{key} is a number",
                _set_metadata("holdout", 4, key, 7),
                f"faithfulness: faithfulness-holdout-4 metadata.{key} must be a nonblank string",
            ),
        )
    ),
    (
        "a group is in both splits",
        _share_group,
        'faithfulness: group "source-development-0" of dataset "example-set" is in both splits '
        "(cases faithfulness-development-0 and faithfulness-holdout-0)",
    ),
    (
        "the metadata holds a nested value",
        _set_metadata("development", 5, "nested", {"deep": True}),
        "faithfulness: faithfulness-development-5 metadata.nested must be a string, "
        'a finite number or a boolean, got {"deep":true}',
    ),
    (
        "a label is no boolean",
        _set("development", 2, "label", "yes"),
        "faithfulness: faithfulness-development-2 needs a boolean label",
    ),
    (
        "a request has more than 65,536 bytes",
        _long_answer,
        "faithfulness: faithfulness-holdout-6 request has",
    ),
]


@pytest.mark.parametrize(
    ("change", "error"),
    [pytest.param(change, error, id=why) for why, change, error in REFUSALS],
)
def test_a_real_fixture_is_refused_when(change: Callable[[Fixture], None], error: str) -> None:
    fixture = real_fixture("faithfulness", per_split=20)
    change(fixture)
    with pytest.raises((TypeError, ValueError)) as refused:
        asyncio.run(check_fixture(fixture))
    assert error in str(refused.value)


def test_the_same_group_text_in_two_datasets_is_accepted() -> None:
    fixture = real_fixture("faithfulness")
    group = case_at(fixture, "development", 0)["evalCase"]["metadata"]["group"]
    other = case_at(fixture, "holdout", 0)["evalCase"]["metadata"]
    other["group"] = group
    other["dataset"] = "another-set"
    assert requests_of(fixture) == 60


def test_cases_of_one_group_in_one_split_are_accepted() -> None:
    fixture = real_fixture("faithfulness")
    first = case_at(fixture, "holdout", 0)["evalCase"]["metadata"]["group"]
    case_at(fixture, "holdout", 1)["evalCase"]["metadata"]["group"] = first
    assert requests_of(fixture) == 60


def _marker_and_counts(fixture: Fixture) -> None:
    _set_marker(value=False)(fixture)
    drop_one(fixture, "development")


def _counts_and_labels(fixture: Fixture) -> None:
    drop_one(fixture, "development")
    _all_labels("development", label=True)(fixture)


def _labels_and_cases(fixture: Fixture) -> None:
    _all_labels("development", label=True)(fixture)
    _delete_metadata("holdout", 0, None)(fixture)


def _label_and_provenance(fixture: Fixture) -> None:
    _set("development", 4, "label", "yes")(fixture)
    _delete_metadata("development", 4, None)(fixture)


def _provenance_and_group(fixture: Fixture) -> None:
    _share_group(fixture)
    _delete_metadata("holdout", 9, "dataset")(fixture)


@pytest.mark.parametrize(
    ("change", "error"),
    [
        pytest.param(_marker_and_counts, "real must be true or absent", id="marker, then counts"),
        pytest.param(
            _counts_and_labels,
            "expected at least 20 development cases, got 19",
            id="counts, then labels",
        ),
        pytest.param(
            _labels_and_cases,
            "the development cases need at least two different human labels",
            id="labels, then cases",
        ),
        pytest.param(
            _label_and_provenance,
            "faithfulness-development-4 needs a boolean label",
            id="the label of a case, then its provenance",
        ),
        pytest.param(
            _provenance_and_group,
            "faithfulness-holdout-9 metadata.dataset must be a nonblank string",
            id="the provenance of a later case, then a group of an earlier one",
        ),
    ],
)
def test_the_first_problem_is_reported_in_the_order_of_the_spec(
    change: Callable[[Fixture], None], error: str
) -> None:
    fixture = real_fixture("faithfulness", per_split=20)
    change(fixture)
    with pytest.raises((TypeError, ValueError), match=error):
        asyncio.run(check_fixture(fixture))


def test_a_folder_of_real_fixtures_with_some_of_the_recipes_is_read_in_the_order_of_the_table(
    tmp_path: Path,
) -> None:
    # Written out of order on purpose.
    sufficiency = write_fixture_file(tmp_path, real_fixture("context-sufficiency"))
    faithfulness = write_fixture_file(tmp_path, real_fixture("faithfulness"))
    loaded = read_fixtures(tmp_path)
    assert [item["fixture"]["id"] for item in loaded] == ["faithfulness", "context-sufficiency"]
    assert [item["fixture_hash"] for item in loaded] == [
        sha256(faithfulness),
        sha256(sufficiency),
    ]


def test_a_folder_with_real_and_fictional_fixtures_is_refused(tmp_path: Path) -> None:
    write_fixture_file(tmp_path, real_fixture("faithfulness"))
    shipped = json.loads((FIXTURE_DIRECTORY / "answer-relevance.v1.json").read_text("utf-8"))
    write_fixture_file(tmp_path, shipped)
    message = (
        "A folder holds real fixtures (faithfulness.v1.json) "
        "and fictional fixtures (answer-relevance.v1.json)"
    )
    with pytest.raises(ValueError, match=r"^" + re.escape(message) + r"$"):
        read_fixtures(tmp_path)


def test_a_folder_without_the_marker_that_lacks_the_file_of_a_recipe_is_refused(
    tmp_path: Path,
) -> None:
    shutil.copytree(FIXTURE_DIRECTORY, tmp_path, dirs_exist_ok=True)
    (tmp_path / "faithfulness.v1.json").unlink()
    (tmp_path / "turn-relevance.v1.json").unlink()
    with pytest.raises(
        ValueError,
        match=r"^Missing fixture files: faithfulness\.v1\.json, turn-relevance\.v1\.json$",
    ):
        read_fixtures(tmp_path)


def test_the_folders_of_one_run_are_read_together_and_a_recipe_in_two_of_them_is_refused(
    tmp_path: Path,
) -> None:
    folders = [tmp_path / name for name in ("a", "b", "c")]
    for folder in folders:
        folder.mkdir()
    write_fixture_file(folders[0], real_fixture("context-sufficiency"))
    write_fixture_file(folders[1], real_fixture("faithfulness"))
    write_fixture_file(folders[2], real_fixture("faithfulness"))
    loaded = read_fixture_folders([str(folders[0]), str(folders[1])])
    assert [item["fixture"]["id"] for item in loaded] == ["faithfulness", "context-sufficiency"]
    message = f"The recipe faithfulness is in two folders: {folders[1]} and {folders[2]}"
    with pytest.raises(ValueError, match=r"^" + re.escape(message) + r"$"):
        read_fixture_folders([str(folders[1]), str(folders[2])])


def labels_of(rows: Sequence[Mapping[str, Any]]) -> list[object]:
    return [row["label"] for row in rows]


def test_the_pilot_takes_10_passes_and_10_failures_of_a_verdict_recipe_in_rounds() -> None:
    fixture = real_fixture("faithfulness", label_at=lambda i: i % 3 != 0)
    chosen = pilot_cases(recipe_of("faithfulness"), fixture["cases"])
    assert len(chosen) == PILOT_CASES
    assert labels_of(chosen).count(True) == labels_of(chosen).count(False) == 10
    # The first ten of each label, in file order.
    development = [row for row in fixture["cases"] if row["split"] == "development"]
    expected = [
        *[row for row in development if row["label"] is True][:10],
        *[row for row in development if row["label"] is False][:10],
    ]
    expected.sort(key=fixture["cases"].index)
    assert chosen == expected


def test_the_pilot_takes_7_7_and_6_cases_of_a_recipe_with_three_labels() -> None:
    recipe = recipe_of("context-sufficiency")
    chosen = pilot_cases(recipe, real_fixture("context-sufficiency")["cases"])
    assert [labels_of(chosen).count(label) for label in recipe.labels] == [7, 7, 6]


def test_the_pilot_takes_all_of_a_label_with_fewer_cases_and_fills_up_with_the_others() -> None:
    fixture = real_fixture("faithfulness", label_at=lambda i: i < 5)
    chosen = pilot_cases(recipe_of("faithfulness"), fixture["cases"])
    assert len(chosen) == PILOT_CASES
    assert labels_of(chosen).count(True) == 5
    assert labels_of(chosen).count(False) == 15


def test_the_pilot_takes_development_cases_only() -> None:
    chosen = pilot_cases(recipe_of("faithfulness"), real_fixture("faithfulness")["cases"])
    assert {row["split"] for row in chosen} == {"development"}


def loaded_of(*recipe_ids: str) -> list[LoadedRecipe]:
    return [{"fixture": real_fixture(recipe_id), "fixture_hash": "x"} for recipe_id in recipe_ids]


def test_the_pilot_keeps_its_three_recipes_of_the_folders_in_the_order_given() -> None:
    chosen = pilot_fixtures(
        loaded_of("faithfulness", "answer-relevance", "context-sufficiency", "citation-grounding")
    )
    ids = [item["fixture"]["id"] for item in chosen]
    assert ids == ["faithfulness", "context-sufficiency", "citation-grounding"]
    assert sorted(PILOT_RECIPES) == sorted(ids)


def test_the_pilot_refuses_folders_that_lack_a_recipe_and_names_the_missing_ones() -> None:
    message = (
        "pilot needs a fixture of each of faithfulness, citation-grounding, context-sufficiency; "
        "missing: citation-grounding, context-sufficiency"
    )
    with pytest.raises(ValueError, match=r"^" + re.escape(message) + r"$"):
        pilot_fixtures(loaded_of("faithfulness", "answer-relevance"))


def test_the_pilot_refuses_a_recipe_with_fewer_than_20_development_cases() -> None:
    fixtures: list[LoadedRecipe] = [
        {"fixture": real_fixture("faithfulness", per_split=19), "fixture_hash": "x"},
        *loaded_of("citation-grounding", "context-sufficiency"),
    ]
    with pytest.raises(
        ValueError, match=r"^pilot needs 20 development cases of faithfulness, found 19$"
    ):
        pilot_fixtures(fixtures)
