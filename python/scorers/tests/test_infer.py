"""Factories fit a definition without explicit generic arguments."""

from __future__ import annotations

import asyncio

from evalmany.core import Dataset, EvalCase, EvalDefinition, run_eval
from evalmany.judge import ModelReply, from_function, rubric_judge
from evalmany.scorers import exact


def test_factories_fit_an_inferred_definition() -> None:
    model = from_function(
        "fake:judge", lambda _: ModelReply(text='{"reason":"right","pass":true}', model="fake")
    )
    definition = EvalDefinition(
        name="capital",
        dataset=Dataset(cases=[EvalCase("france", "France", "Paris")]),
        task=lambda country: "Paris",
        scorers=[exact(), rubric_judge(model=model, rubric="Name the capital.")],
    )
    assert asyncio.run(run_eval(definition)).summary.ok
