"""`help()` and `inspect.signature` show the default of an omitted `expected` as a fixed text."""

from __future__ import annotations

import inspect
from typing import Any

import pytest

from trialkit.scorers import (
    conversation_tool_calls,
    edit_distance,
    exact,
    includes,
    json_similarity,
    list_match,
    numeric,
    set_match,
    tool_calls,
)


@pytest.mark.parametrize(
    "factory",
    [
        conversation_tool_calls,
        edit_distance,
        exact,
        includes,
        json_similarity,
        list_match,
        numeric,
        set_match,
        tool_calls,
    ],
)
def test_the_default_of_expected_has_a_fixed_text(factory: Any) -> None:
    signature = inspect.signature(factory)

    assert repr(signature.parameters["expected"].default) == "UNSET"
    assert "object at 0x" not in str(signature)
