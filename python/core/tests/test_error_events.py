"""Shared additive event classification, before serialization loses exception brands."""

from __future__ import annotations

import json
from collections.abc import Sequence
from typing import Any

import pytest

from evalmany.core import CaseResult, InfrastructureError, ScoreValue, TrialContext, run_eval
from evalmany.core._errors import misuse
from evalmany.core._events import Event
from python.core.tests.support import asynctest, read_spec, single_case_eval

ROWS = read_spec("fixtures/error-events.json")["cases"]


def thrown(row: dict[str, Any]) -> Exception:
    if row["kind"] == "infrastructure":
        return InfrastructureError(row["message"])
    if row["kind"] == "misuse":
        return misuse(TypeError(row["message"]))
    return ValueError(row["message"])


class Collected:
    def __init__(self) -> None:
        self.events: list[Event] = []

    def on_event(self, event: Event) -> None:
        self.events.append(event)


@pytest.mark.parametrize("row", ROWS, ids=lambda row: row["name"])
@asynctest
async def test_task_error_class_survives_serialization(row: dict[str, Any]) -> None:
    async def task(value: str, ctx: TrialContext) -> str:
        raise thrown(row)

    reporter = Collected()
    result = await run_eval(single_case_eval(task), reporters=[reporter])
    event = next(event for event in reporter.events if event["type"] == "TrialCompleted")
    assert event["outcome"] == row["outcome"]
    assert event.get("errorClass") == row.get("errorClass")
    assert event["error"]["message"] == row["message"]
    assert result.cases[0].trials[0].error_class == row.get("errorClass")
    assert json.loads(json.dumps(event)).get("errorClass") == row.get("errorClass")


@pytest.mark.parametrize("row", ROWS, ids=lambda row: row["name"])
@asynctest
async def test_check_error_class_survives_serialization(row: dict[str, Any]) -> None:
    class Check:
        name = "quality"

        def evaluate(self, results: Sequence[CaseResult]) -> ScoreValue:
            raise thrown(row)

    async def task(value: str, ctx: TrialContext) -> str:
        return "right"

    reporter = Collected()
    await run_eval(single_case_eval(task, checks=[Check()]), reporters=[reporter])
    event = next(event for event in reporter.events if event["type"] == "CheckCompleted")
    assert event["outcome"] == row["outcome"]
    assert event.get("errorClass") == row.get("errorClass")
    assert row["message"] in event["reason"]
    assert json.loads(json.dumps(event)).get("errorClass") == row.get("errorClass")


@asynctest
async def test_invalid_result_and_filter_are_misuse() -> None:
    class InvalidResult:
        name = "result"

        def evaluate(self, results: Sequence[CaseResult]) -> ScoreValue:
            return ScoreValue(float("nan"), passed=True)

    class InvalidFilter:
        name = "where"

        def where(self, case: object) -> bool:
            raise ValueError("bad filter")

        def evaluate(self, results: Sequence[CaseResult]) -> ScoreValue:
            return ScoreValue(1, passed=True)

    async def task(value: str, ctx: TrialContext) -> str:
        return "right"

    result = await run_eval(single_case_eval(task, checks=[InvalidResult(), InvalidFilter()]))
    assert [(check.outcome, check.error_class) for check in result.checks] == [
        ("error", "misuse"),
        ("error", "misuse"),
    ]
