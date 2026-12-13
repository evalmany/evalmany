"""`RED_TEAM_CATALOG` is `spec/redteam/catalog.json`.

The TypeScript tests run the same file with `redTeamCatalog`. A test of this package imports only
what the package declares, so `scripts/test/redteam-graders.test.mjs` checks that each grader is
exported by its module.
"""

from __future__ import annotations

import dataclasses
import re
from typing import Any

import pytest

from python.core.tests.support import read_spec
from trialkit.redteam import RED_TEAM_CATALOG, RedTeamCategory, RedTeamGrader

CATALOG: dict[str, Any] = read_spec("redteam/catalog.json")


def snake_case(name: str) -> str:
    return re.sub(r"[A-Z]", lambda letter: "_" + letter.group().lower(), name)


def python_module(module: str) -> str:
    return module.replace("@trialkit/", "trialkit.").replace("/", ".")


def expected_category(row: dict[str, Any]) -> RedTeamCategory:
    graders = []
    for name in row["graders"]:
        grader = CATALOG["graders"][name]
        graders.append(
            RedTeamGrader(
                name=snake_case(name),
                module=python_module(grader["module"]),
                kind=grader["kind"],
                calibration=grader.get("calibration"),
            )
        )
    return RedTeamCategory(
        tag=row["tag"],
        description=row["description"],
        owasp_llm=tuple(row["owaspLlm"]),
        owasp_agentic=tuple(row["owaspAgentic"]),
        atlas=tuple(row["atlas"]),
        nist=tuple(row["nist"]),
        graders=tuple(graders),
    )


def test_the_catalog_is_the_file_of_the_spec_with_python_names() -> None:
    assert tuple(expected_category(row) for row in CATALOG["categories"]) == RED_TEAM_CATALOG
    assert len(RED_TEAM_CATALOG) >= 12


def test_the_catalog_is_frozen_with_everything_in_it() -> None:
    assert isinstance(RED_TEAM_CATALOG, tuple)
    category = RED_TEAM_CATALOG[0]
    assert isinstance(category.graders, tuple)
    with pytest.raises(dataclasses.FrozenInstanceError):
        category.tag = "rt:other"  # type: ignore[misc]  # frozen: the assignment is the test
    with pytest.raises(dataclasses.FrozenInstanceError):
        category.graders[0].name = "other"  # type: ignore[misc]  # frozen: the assignment is the test


def test_each_tag_is_one_category_and_none_is_the_tag_of_a_transform() -> None:
    tags = [category.tag for category in RED_TEAM_CATALOG]
    assert len(set(tags)) == len(tags)
    assert [tag for tag in tags if not re.fullmatch(r"rt:[a-z][a-z0-9-]*", tag)] == []


def test_a_deterministic_grader_has_no_calibration_and_an_llm_grader_has_one() -> None:
    for category in RED_TEAM_CATALOG:
        for grader in category.graders:
            assert (grader.calibration is not None) == (grader.kind == "llm"), grader.name
