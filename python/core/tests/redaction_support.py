"""The shared redaction fixture as a Python eval, for the tests of core and of the reporters.

`spec/fixtures/redaction.json` gives the cases, the evidence that the task and the scorer record,
and the policy. `fixture_eval` makes the eval, and `redact_fixture` is the policy: it replaces the
sentinel in every field of a record.
"""

from __future__ import annotations

import json
from dataclasses import replace
from typing import Any

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    RedactionRecord,
    ScoreValue,
    TrialContext,
    scorer,
)
from python.core.tests.support import read_spec

FIXTURE = read_spec("fixtures/redaction.json")
SENTINEL: str = FIXTURE["replace"]["from"]
REPLACEMENT: str = FIXTURE["replace"]["to"]
MARKER = "[redaction failed]"
RUN_OPTIONS = {"labels": FIXTURE["labels"], "config": FIXTURE["config"]}


def redact_fixture(record: RedactionRecord) -> RedactionRecord:
    """The policy of the fixture: replace the sentinel in every field of the record."""
    changed: RedactionRecord = json.loads(json.dumps(record).replace(SENTINEL, REPLACEMENT))
    return changed


class Coverage:
    """The set check of the fixture: it covers the case `wrong`, and fails with the evidence."""

    name = "coverage"

    def where(self, case: EvalCase[Any, Any]) -> bool:
        return case.id == "wrong"

    def evaluate(self, results: Any) -> ScoreValue:
        check = FIXTURE["check"]
        return ScoreValue(check["value"], check["pass"], check["reason"], check["data"])


def _error_class(name: str, base: type[Exception]) -> type[Exception]:
    """A class with the name of the fixture, which is no Python name."""
    return type(name, (base,), {})


@scorer(name="answer", version="1")
def answer(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
    task = FIXTURE["task"]
    if output != task["output"] or ctx.spans[0]["name"] != task["span"]["name"]:
        raise AssertionError("the scorer did not get the original data")
    if case.id == "wrong":
        score = FIXTURE["score"]
        data = {"expected": case.expected, "metadata": dict(case.metadata)}
        return ScoreValue(score["value"], score["pass"], score["reason"], data)
    error = FIXTURE["error"]
    cause = _error_class(error["cause"]["name"], Exception)(error["cause"]["message"])
    outage = _error_class(error["name"], InfrastructureError)(error["message"])
    outage.__cause__ = cause
    raise outage


async def fixture_task(input: dict[str, str], ctx: TrialContext) -> str:
    if SENTINEL not in input["text"]:
        raise AssertionError("the task did not get the original input")
    task = FIXTURE["task"]
    ctx.trace_id = task["traceId"]
    for name, value in task["metrics"].items():
        ctx.metric(name, value)
    ctx.attach("notes", task["attachment"])
    ctx.log(task["log"]["message"], data=task["log"]["data"])
    ctx.span(task["span"])
    return str(task["output"])


def fixture_eval(**overrides: Any) -> EvalDefinition[Any, Any, Any]:
    """The eval of the fixture: the case `wrong` fails with evidence, and `outage` ends in `error`.

    `overrides` replace fields of the definition, for example `dataset`.
    """
    cases = [
        EvalCase(row["id"], row["input"], row.get("expected"), metadata=row.get("metadata", {}))
        for row in FIXTURE["cases"]
    ]
    definition = EvalDefinition(
        name="record-redaction",
        dataset=Dataset(cases=cases),
        task=fixture_task,
        scorers=[answer],
        checks=[Coverage()],
    )
    return replace(definition, **overrides)
