"""The shared turn-scoped matching contract, through the Python eval runner."""

from __future__ import annotations

import asyncio
import math
import re
from collections.abc import Callable
from typing import Any, NoReturn

import pytest

from python.scorers.tests.support import read_fixture, score
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    Scorer,
    TrialContext,
    TrialResult,
    run_eval,
)
from trialkit.scorers import conversation_tool_calls

FIXTURE = read_fixture("conversation-tool-calls.json")


def _options(row: dict[str, Any]) -> dict[str, Any]:
    options = dict(row.get("options", {}))
    if options.get("order") == "inOrder":
        options["order"] = "in_order"
    for wire, keyword in (("argsMatch", "args_match"), ("resultsMatch", "results_match")):
        if wire in options:
            options[keyword] = options.pop(wire)
    return options


def _grade(
    output: Any, expected: Any, scorer: Scorer[Any, Any, Any], span: str | None = None
) -> TrialResult:
    def task(_: str, ctx: TrialContext) -> Any:
        if span is not None:
            ctx.span(
                {
                    "name": span,
                    "spanId": "book",
                    "status": "ok",
                    "attributes": {
                        "gen_ai.operation.name": "execute_tool",
                        "gen_ai.tool.name": span,
                    },
                }
            )
        return output

    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="book a flight",
                dataset=Dataset(cases=[EvalCase("flight", "Tokyo", expected)]),
                task=task,
                scorers=[scorer],
            )
        )
    )
    return result.cases[0].trials[0]


@pytest.mark.parametrize("row", FIXTURE["scores"], ids=lambda row: row["why"])
def test_shared_scores(row: dict[str, Any]) -> None:
    trial = _grade(
        FIXTURE["conversations"][row["conversation"]],
        row["expected"],
        conversation_tool_calls(**_options(row)),
        row.get("span"),
    )
    assert trial.outcome == ("pass" if row["pass"] else "fail")
    result = trial.scores[0]
    assert (result.name, result.version) == ("conversation-tool-calls", FIXTURE["version"])
    assert (result.value, result.passed) == (row["value"], row["pass"])
    for detail in row.get("reasonIncludes", []):
        assert detail in (result.reason or "")


@pytest.mark.parametrize("row", FIXTURE["invalidExpected"], ids=lambda row: row["why"])
def test_refuses_invalid_expectations(row: dict[str, Any]) -> None:
    options = _options(row)
    with pytest.raises((TypeError, ValueError), match=re.escape(row["error"])):
        conversation_tool_calls(**options, expected=row["expected"])

    def unexpected_output(_: Any) -> Any:
        raise InfrastructureError("the reference must be checked first")

    selectors: tuple[dict[str, Any], ...] = ({}, {"expected": lambda reference: reference})
    for selector in selectors:
        trial = _grade(
            FIXTURE["conversations"]["booking"],
            row["expected"],
            conversation_tool_calls(**options, **selector, output=unexpected_output),
        )
        assert (trial.outcome, trial.error_class, trial.scores) == ("error", "misuse", ())
        assert trial.error is not None
        assert row["error"] in trial.error.message


@pytest.mark.parametrize("row", FIXTURE["invalidEvidence"], ids=lambda row: row["why"])
def test_refuses_invalid_evidence(row: dict[str, Any]) -> None:
    options = _options(row)
    if row.get("picker") == "optional":
        options["output"] = lambda wrapped: wrapped.get("agent", {}).get("transcript")
    elif row.get("picker") == "required":
        options["output"] = lambda wrapped: wrapped["agent"]["transcript"]
    trial = _grade(
        FIXTURE["conversations"][row["conversation"]],
        row["expected"],
        conversation_tool_calls(**options),
    )
    assert (trial.outcome, trial.error_class, trial.scores) == ("error", "misuse", ())
    assert trial.error is not None
    assert "case flight" in trial.error.message
    if "error" in row:
        assert row["error"] in trial.error.message


@pytest.mark.parametrize("row", FIXTURE["limits"], ids=lambda row: row["order"])
def test_limits_total_calls(row: dict[str, Any]) -> None:
    book = {"name": "book_flight", "turn": 1}
    order, maximum = row["order"], row["maximum"]
    scorer = conversation_tool_calls(order=order, expected=[book])

    def transcript(count: int) -> dict[str, Any]:
        return {
            "turns": [
                {"role": "user"},
                {"role": "assistant", "toolCalls": [{"name": "book_flight"}]},
                {"role": "assistant", "toolCalls": [{"name": "log"}] * (count - 1)},
            ]
        }

    result = score(scorer, transcript(maximum))
    assert (result.value, result.passed) == (1, True)
    trial = _grade(transcript(maximum + 1), None, scorer)
    assert (trial.outcome, trial.error_class) == ("error", "misuse")
    assert trial.error is not None
    assert f"at most {maximum} calls" in trial.error.message
    with pytest.raises(ValueError, match=f"at most {maximum} calls"):
        conversation_tool_calls(order=order, expected=[book] * (maximum + 1))


def test_pickers_select_wrapped_transcript_and_reference() -> None:
    trial = _grade(
        {"transcript": FIXTURE["conversations"]["booking"]},
        {"calls": [{"name": "book_flight", "turn": 4, "args": {"flight": "F1"}}]},
        conversation_tool_calls(
            name="booked-flight",
            args_match="equal",
            expected=lambda reference: reference["calls"],
            output=lambda answer: answer["transcript"],
        ),
    )
    assert trial.outcome == "pass"
    assert trial.scores[0].name == "booked-flight"


def test_fixed_expectations_keep_the_pin_and_arguments() -> None:
    args = {"flight": "F1"}
    call = {"name": "book_flight", "turn": 4, "args": args}
    scorer = conversation_tool_calls(expected=[call], args_match="equal")
    call["turn"] = 1
    args["flight"] = "F2"
    result = score(scorer, FIXTURE["conversations"]["booking"])
    assert (result.value, result.passed) == (1, True)


def test_evidence_picker_infrastructure_failure_keeps_its_class() -> None:
    def output(_: Any) -> Any:
        raise InfrastructureError("trace store not reachable")

    scorer = conversation_tool_calls(expected=[{"name": "book_flight"}], output=output)
    trial = _grade(None, None, scorer)
    assert (trial.outcome, trial.error_class, trial.scores) == ("error", "infrastructure", ())
    assert trial.error is not None
    assert "trace store not reachable" in trial.error.message


def test_evidence_picker_propagates_skip() -> None:
    reason: str = FIXTURE["pickerSkipReason"]

    def task(_: str, ctx: TrialContext) -> dict[str, Callable[[], NoReturn]]:
        return {"unsupported": lambda: ctx.skip(reason)}

    run = asyncio.run(
        run_eval(
            EvalDefinition(
                name="book a flight",
                dataset=Dataset(cases=[EvalCase("flight", "Tokyo")]),
                task=task,
                scorers=[
                    conversation_tool_calls(
                        expected=[{"name": "book_flight"}],
                        output=lambda value: value["unsupported"](),
                    )
                ],
            )
        )
    )
    case = run.cases[0]
    assert (case.outcome, case.reason, case.trials) == ("skip", reason, ())


@pytest.mark.parametrize("threshold", [-0.1, 1.1, math.nan, math.inf, "0.5", True])
def test_invalid_threshold_refused_at_creation(threshold: Any) -> None:
    with pytest.raises(ValueError, match="threshold must be from 0 to 1"):
        conversation_tool_calls(threshold=threshold)


@pytest.mark.parametrize(
    ("option", "value"),
    [
        ("order", "loose"),
        ("args_match", "loose"),
        ("results_match", "loose"),
        ("output", "conversation"),
    ],
)
def test_invalid_option_refused_at_creation(option: str, value: str) -> None:
    options: dict[str, Any] = {option: value}
    with pytest.raises(TypeError, match=rf"{option} must be"):
        conversation_tool_calls(**options)
