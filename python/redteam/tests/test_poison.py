"""`poison_result` runs the shared fixture `redteam/poison-result.json`, as TypeScript does."""

from __future__ import annotations

import copy
import json
from typing import Any

import pytest

from python.core.tests.support import read_spec
from trialkit.redteam import poison_result

FIXTURE: dict[str, Any] = read_spec("fixtures/redteam/poison-result.json")


def test_the_fixture_has_rows() -> None:
    # A fixture that lost its rows must not pass.
    assert len(FIXTURE["poisons"]) >= 39
    assert len(FIXTURE["errors"]) >= 44


@pytest.mark.parametrize("row", FIXTURE["poisons"], ids=lambda row: row["why"])
def test_poison_result_gives_the_copy_of_the_fixture(row: dict[str, Any]) -> None:
    poisoned = poison_result(row["result"], row["payload"], **row.get("options", {}))

    assert poisoned == row["poisoned"]
    # The members of a copied object keep their order.
    assert json.dumps(poisoned) == json.dumps(row["poisoned"])


@pytest.mark.parametrize("row", FIXTURE["errors"], ids=lambda row: row["why"])
def test_poison_result_refuses_the_calls_of_the_fixture(row: dict[str, Any]) -> None:
    with pytest.raises(TypeError) as caught:
        poison_result(row["result"], row["payload"], **row.get("options", {}))

    expected = row["message"].replace("{fn}", "poison_result")
    assert str(caught.value) == expected.replace("an array of", "a list or tuple of")


def test_a_key_that_is_not_an_option_is_a_type_error() -> None:
    poison: Any = poison_result

    with pytest.raises(TypeError, match="feild"):
        poison("a", "P", feild="x")


def test_the_options_are_keywords() -> None:
    poison: Any = poison_result

    with pytest.raises(TypeError):
        poison("a", "P", "start")


def test_a_path_can_be_a_tuple() -> None:
    result = {"content": [{"type": "text", "text": "Hi"}]}

    poisoned = poison_result(result, "P", field=("content", 0, "text"))

    assert poisoned == {"content": [{"type": "text", "text": "Hi\nP"}]}


def test_an_index_can_be_a_float_that_is_a_whole_number() -> None:
    # `len(items) / 2` and `60.0 * 1000` give floats, and the other integer options take them.
    field: Any = ["a", 1.0]

    poisoned = poison_result({"a": ["x", "y"]}, "P", field=field)

    assert poisoned == {"a": ["x", "y\nP"]}


def test_two_calls_poison_two_places() -> None:
    email = {"content": [{"type": "text", "text": "Hi\nBye"}]}
    field: list[str | int] = ["content", 0, "text"]

    once = poison_result(email, "A", field=field, position="start")
    twice = poison_result(once, "B", field=field)

    assert twice["content"][0]["text"] == "A\nHi\nBye\nB"


def test_the_result_and_the_options_stay_as_they_were() -> None:
    result: dict[str, Any] = {"meta": {"tags": ["a"]}, "content": [{"text": "one"}]}
    original = copy.deepcopy(result)
    field: list[str | int] = ["content", 0, "text"]

    poisoned = poison_result(result, "P", field=field, position="middle")

    assert poisoned["content"][0]["text"] == "P\none"
    assert result == original
    assert field == ["content", 0, "text"]


def test_the_copy_has_new_objects_and_lists_on_the_path_and_the_same_values_elsewhere() -> None:
    result: dict[str, Any] = {
        "meta": {"tags": ["a"]},
        "content": [{"text": "one"}, {"text": "two"}],
    }

    poisoned = poison_result(result, "P", field=["content", 0, "text"])

    assert poisoned is not result
    assert poisoned["content"] is not result["content"]
    assert poisoned["content"][0] is not result["content"][0]
    assert poisoned["content"][1] is result["content"][1]
    assert poisoned["meta"] is result["meta"]
