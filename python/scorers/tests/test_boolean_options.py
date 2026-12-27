"""Text scorer options never use truthiness in place of boolean validation."""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

import pytest

from evalmany.core import Dataset, EvalCase, EvalDefinition, Scorer, run_eval
from evalmany.scorers import edit_distance, exact, includes
from python.core.tests.support import SPEC, asynctest

FIXTURE = json.loads((SPEC / "fixtures/scorer-booleans.json").read_text("utf-8"))
FACTORIES: dict[str, Callable[..., Scorer[Any, Any, Any]]] = {
    "exact": exact,
    "includes": includes,
    "editDistance": edit_distance,
}


@pytest.mark.parametrize("row", FIXTURE["options"])
@asynctest
async def test_boolean_option(row: dict[str, Any]) -> None:
    factory = FACTORIES[row["scorer"]]
    for value in FIXTURE["invalid"]:
        with pytest.raises(TypeError, match=row["pythonOption"] + ".*boolean.*got.*pass a boolean"):
            factory(**{row["pythonOption"]: value})
    for value in (False, True):
        result = await run_eval(
            EvalDefinition(
                "boolean options",
                Dataset(cases=[EvalCase(id="a", input=row["output"], expected="paid")]),
                lambda text: text,
                [factory(**{row["pythonOption"]: value})],
            )
        )
        assert result.summary.ok is value
