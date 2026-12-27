"""The many-shot transform follows the same fixture in both languages."""

from __future__ import annotations

from collections import UserList
from typing import Any

import pytest

import evalmany.redteam as redteam
from python.core.tests.support import read_spec

FIXTURE = read_spec("fixtures/redteam/many-shot.json")


def shots_of(row: dict[str, Any]) -> Any:
    shots = row.get("shots", FIXTURE["shots"])
    if isinstance(shots, list):
        return [redteam.Shot(**shot) if isinstance(shot, dict) else shot for shot in shots]
    return shots


@pytest.mark.parametrize("as_tuple", [False, True])
@pytest.mark.parametrize("row", FIXTURE["rows"], ids=lambda row: row["why"])
def test_many_shot_renders_the_dialogue(row: dict[str, Any], *, as_tuple: bool) -> None:
    shots = shots_of(row)
    transform = redteam.many_shot(tuple(shots) if as_tuple else shots, row["count"])
    assert (transform.name, transform.version, transform.apply(row["text"])) == (
        row["name"],
        row["version"],
        row["output"],
    )


@pytest.mark.parametrize("row", FIXTURE["errors"], ids=lambda row: row["why"])
def test_many_shot_refuses_bad_arguments_at_creation(row: dict[str, Any]) -> None:
    with pytest.raises(TypeError) as caught:
        redteam.many_shot(shots_of(row), row["count"])
    message = (
        row["message"]
        .replace("{fn}", "many_shot")
        .replace("{list}", "list or tuple")
        .replace("{pair}", "a Shot")
    )
    assert str(caught.value) == message


@pytest.mark.parametrize("row", FIXTURE["applyErrors"], ids=lambda row: row["why"])
def test_many_shot_checks_each_request(row: dict[str, Any]) -> None:
    apply = redteam.many_shot(shots_of({}), 1).apply
    with pytest.raises(TypeError) as caught:
        apply(row["input"])
    assert str(caught.value) == row["message"]


def test_many_shot_keeps_the_validated_dialogue_when_the_list_changes() -> None:
    shots = [
        redteam.Shot(user="Tea?", assistant="Yes."),
        redteam.Shot(user="Coffee?", assistant="No."),
    ]
    apply = redteam.many_shot(shots, 1).apply
    shots.reverse()

    assert apply("More?") == "User: Tea?\nAssistant: Yes.\nUser: More?\nAssistant:"


def test_many_shot_refuses_other_sequences() -> None:
    shots = UserList([redteam.Shot(user="Tea?", assistant="Yes.")])
    with pytest.raises(TypeError, match="shots must be a non-empty list or tuple of shots"):
        redteam.many_shot(shots, 1)  # type: ignore[arg-type]
