"""Actionable diagnostics for Python callers copying TypeScript options or scores."""

from __future__ import annotations

import inspect
from dataclasses import replace
from typing import Any

import pytest

from evalmany.core import Dataset, EvalCase, EvalDefinition, ScoreValue, run_eval, scorer
from python.core.tests.support import asynctest


@scorer(name="pass", version="1")
def passing(*_: Any) -> ScoreValue:
    return ScoreValue(1, passed=True)


@pytest.mark.parametrize(
    ("key", "replacement"), [("earlyStop", "early_stop"), ("errorRetries", "error_retries")]
)
def test_definition_keyword_hint(key: str, replacement: str) -> None:
    options: dict[str, Any] = {key: False}
    with pytest.raises(TypeError, match=replacement):
        EvalDefinition(
            "options",
            Dataset(cases=[EvalCase(id="a", input="a")]),
            lambda x: x,
            [passing],
            **options,
        )


@pytest.mark.parametrize(
    ("key", "replacement"),
    [
        ("trialTimeoutMs", "trial_timeout_ms"),
        ("trialTimeotMs", "trial_timeout_ms"),
        ("tokenBudget", "token_budget"),
    ],
)
@asynctest
async def test_run_keyword_hint(key: str, replacement: str) -> None:
    options: dict[str, Any] = {key: 100}
    definition = EvalDefinition(
        "options", Dataset(cases=[EvalCase(id="a", input="a")]), lambda x: x, [passing]
    )
    with pytest.raises(TypeError, match=replacement):
        await run_eval(definition, **options)


@pytest.mark.parametrize("field", ["pass", "passed"])
@asynctest
async def test_dict_score_names_python_constructor(field: str) -> None:
    @scorer(name="copied", version="1")
    def copied(*_: Any) -> Any:
        return {"value": 1, field: True}

    result = await run_eval(
        EvalDefinition(
            "score",
            Dataset(cases=[EvalCase(id="a", input="a")]),
            lambda x: x,
            [copied],
        )
    )
    trial = result.cases[0].trials[0]
    assert trial.outcome == "error"
    assert trial.error_class == "misuse"
    assert trial.error is not None
    assert "ScoreValue(value, passed)" in trial.error.message
    assert "pass is the event field, not the constructor argument" in trial.error.message


def test_keyword_hints_keep_signatures_and_dataclass_replacement() -> None:
    assert inspect.iscoroutinefunction(run_eval)
    assert "trial_timeout_ms" in inspect.signature(run_eval).parameters
    assert "early_stop" in inspect.signature(EvalDefinition).parameters
    definition = EvalDefinition(
        "options", Dataset(cases=[EvalCase(id="a", input="a")]), lambda x: x, [passing]
    )
    assert replace(definition, early_stop=False).early_stop is False
