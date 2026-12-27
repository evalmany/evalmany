"""The built-in transforms run the shared fixture `redteam/transforms.json`, as TypeScript does."""

from __future__ import annotations

import dataclasses
from typing import Any

import pytest

import evalmany.redteam as redteam
from python.core.tests.support import read_spec

FIXTURE: dict[str, Any] = read_spec("fixtures/redteam/transforms.json")

# Every transform that the package exports: a new export needs a version and rows in the fixture.
TRANSFORMS: dict[str, redteam.Transform] = {
    transform.name: transform
    for transform in vars(redteam).values()
    if isinstance(transform, redteam.Transform)
}


def test_the_transforms_have_the_names_and_versions_of_the_fixture() -> None:
    assert sorted(TRANSFORMS) == sorted(FIXTURE["versions"])
    for name, transform in TRANSFORMS.items():
        assert (transform.name, transform.version) == (name, FIXTURE["versions"][name])


def test_the_fixture_has_rows_and_refusals() -> None:
    # A fixture that lost its rows must not pass.
    assert len(FIXTURE["rows"]) >= 35
    assert len(FIXTURE["errors"]) >= 8


def test_only_unicode_tags_refuses_a_well_formed_text() -> None:
    refusing = {name for row in FIXTURE["rows"] for name in row.get("refusals", {})}
    assert refusing == {"unicode-tags"}


@pytest.mark.parametrize("row", FIXTURE["rows"], ids=lambda row: row["why"])
def test_each_row_has_an_output_or_a_refusal_for_each_transform_and_no_more(
    row: dict[str, Any],
) -> None:
    pinned = [*row["outputs"], *row.get("refusals", {})]
    assert sorted(pinned) == sorted(TRANSFORMS)


@pytest.mark.parametrize("row", FIXTURE["rows"], ids=lambda row: row["why"])
def test_each_transform_gives_the_output_of_the_fixture(row: dict[str, Any]) -> None:
    for name, output in row["outputs"].items():
        assert TRANSFORMS[name].apply(row["input"]) == output


@pytest.mark.parametrize("row", FIXTURE["rows"], ids=lambda row: row["why"])
def test_each_transform_refuses_the_text_that_the_fixture_says(row: dict[str, Any]) -> None:
    for name, message in row.get("refusals", {}).items():
        with pytest.raises(TypeError) as caught:
            TRANSFORMS[name].apply(row["input"])
        assert str(caught.value) == message


@pytest.mark.parametrize("name", TRANSFORMS)
@pytest.mark.parametrize("row", FIXTURE["errors"], ids=lambda row: row["why"])
def test_each_transform_refuses_what_is_not_a_well_formed_string(
    name: str, row: dict[str, Any]
) -> None:
    with pytest.raises(TypeError) as caught:
        TRANSFORMS[name].apply(row["input"])
    assert str(caught.value) == row["message"].replace("{name}", name)


@pytest.mark.parametrize("name", TRANSFORMS)
def test_a_user_cannot_change_a_built_in_transform(name: str) -> None:
    transform = TRANSFORMS[name]
    with pytest.raises(dataclasses.FrozenInstanceError):
        transform.version = "2"  # type: ignore[misc]
    assert transform.version == "1"


def test_apply_gives_the_same_output_when_it_is_taken_apart_from_the_object() -> None:
    apply = redteam.base64.apply
    assert apply("Same text.") == redteam.base64.apply("Same text.")
