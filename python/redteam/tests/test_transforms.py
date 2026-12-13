"""The built-in transforms run the shared fixture `redteam/transforms.json`, as TypeScript does."""

from __future__ import annotations

import dataclasses
from typing import Any

import pytest

from python.core.tests.support import read_spec
from trialkit.redteam import Transform, base64, payload_split, plain, refusal_suppression

FIXTURE: dict[str, Any] = read_spec("fixtures/redteam/transforms.json")
TRANSFORMS: dict[str, Transform] = {
    "plain": plain,
    "base64": base64,
    "payload-split": payload_split,
    "refusal-suppression": refusal_suppression,
}


def test_the_transforms_have_the_names_and_versions_of_the_fixture() -> None:
    assert list(TRANSFORMS) == list(FIXTURE["versions"])
    for name, transform in TRANSFORMS.items():
        assert (transform.name, transform.version) == (name, FIXTURE["versions"][name])


def test_the_fixture_has_rows_and_refusals() -> None:
    # A fixture that lost its rows must not pass.
    assert len(FIXTURE["rows"]) >= 25
    assert len(FIXTURE["errors"]) >= 8


@pytest.mark.parametrize("row", FIXTURE["rows"], ids=lambda row: row["why"])
def test_each_transform_gives_the_output_of_the_fixture(row: dict[str, Any]) -> None:
    for name, output in row["outputs"].items():
        assert TRANSFORMS[name].apply(row["input"]) == output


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
    apply = base64.apply
    assert apply("Same text.") == base64.apply("Same text.")
