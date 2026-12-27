"""A scorer factory refuses a keyword that is no option, and names it: a typo changes no eval."""

from __future__ import annotations

from typing import Any

import pytest

import evalmany.scorers as scorers

FACTORIES = sorted(name for name in scorers.__all__ if name != "Scorer")


def test_finds_the_factories_of_the_package() -> None:
    assert "exact" in FACTORIES
    assert "tool_policy" in FACTORIES


@pytest.mark.parametrize("name", FACTORIES)
def test_a_factory_refuses_a_keyword_that_is_no_option(name: str) -> None:
    factory: Any = getattr(scorers, name)

    with pytest.raises(TypeError, match="bogus"):
        factory(bogus=1)
