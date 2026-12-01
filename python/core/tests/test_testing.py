"""Tests of `trialkit.core.testing`: the context that a test makes to call a scorer by hand."""

from __future__ import annotations

import inspect
from typing import Any, cast

import pytest

from trialkit.core import Attachment, EvalCase, ScoreValue, Span, TokenUsage, TrialContext, scorer
from trialkit.core.testing import trial_context


def test_makes_a_context_with_a_case_id_and_a_trial() -> None:
    ctx = trial_context(case_id="double-charge", trial=2)

    assert (ctx.case_id, ctx.trial) == ("double-charge", 2)


def test_defaults_to_the_first_trial_of_a_case_named_case() -> None:
    ctx = trial_context()

    assert (ctx.case_id, ctx.trial) == ("case", 1)


def test_a_scorer_records_on_it_and_a_test_reads_the_spans_back() -> None:
    span = cast(Span, {"name": "chat", "spanId": "s1", "attributes": {}, "status": "ok"})

    @scorer(name="records", version="1")
    def records(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        ctx.span(span)
        ctx.log("scored", data={"output": output})
        ctx.add_usage(input_tokens=3)
        ctx.metric("latency", 1.5)
        return ScoreValue(1.0, passed=True)

    ctx = trial_context()
    result = records.score(EvalCase("c", "q"), "answer", ctx)

    assert isinstance(result, ScoreValue)
    assert result.passed
    assert [item["spanId"] for item in ctx.spans] == ["s1"]


def test_recorded_attachments_usage_and_metrics_are_available_as_snapshots() -> None:
    ctx = trial_context()
    assert list(ctx.attachments) == []
    assert ctx.usage is None
    assert ctx.metrics == {}

    value = {"answer": [1]}
    ctx.attach("reply", value)
    value["answer"].append(2)
    ctx.add_usage(input_tokens=3, output_tokens=2)
    ctx.metric("latency", 1.5)
    metrics = ctx.metrics
    ctx.metric("latency", 2)
    ctx.attachments[0].value["answer"].clear()
    assert ctx.attachments == (Attachment("reply", {"answer": [1]}),)
    assert ctx.usage == TokenUsage(input_tokens=3, output_tokens=2)
    assert metrics == {"latency": 1.5}
    assert ctx.metrics == {"latency": 2}


@pytest.mark.parametrize("case_id", ["", 5, None])
def test_refuses_a_case_id_that_is_not_a_non_empty_string(case_id: Any) -> None:
    with pytest.raises(TypeError, match="trial_context: case_id must be a non-empty string"):
        trial_context(case_id=case_id)


@pytest.mark.parametrize("trial", [0, -1, 1.5, True, "1", None])
def test_refuses_a_trial_that_is_not_an_integer_from_1(trial: Any) -> None:
    with pytest.raises(ValueError, match="trial_context: trial must be an integer >= 1"):
        trial_context(trial=trial)


def test_the_parameters_of_the_constructor_are_private() -> None:
    names = list(inspect.signature(TrialContext).parameters)

    assert names
    assert all(name.startswith("_") for name in names)
