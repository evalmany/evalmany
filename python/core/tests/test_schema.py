"""Tests of the validator in `support.py`. A validator that accepts everything would make every
test that uses it pass for nothing, so these tests check that it refuses what the schema refuses."""

from __future__ import annotations

import copy
from typing import Any

import pytest

from evalmany.core._spans import validate_spans
from python.core.tests.support import (
    EVENT_SCHEMA,
    Schema,
    SchemaError,
    assert_valid_event,
    event_problems,
    read_spec,
)

BASE = {"schemaVersion": 1, "runId": "run-1", "time": "2026-11-01T10:11:12.345Z"}

HASH = "sha256:" + "0" * 64

RUN_STARTED: dict[str, Any] = {
    **BASE,
    "type": "RunStarted",
    "evalName": "capitals",
    "dataset": {"id": "d", "hash": HASH, "size": 2},
    "library": {"name": "evalmany-core", "version": "0.0.0"},
    "policy": {"trials": 1, "verdict": "all", "earlyStop": True, "errorRetries": 0},
    "labels": {"model": "m"},
}
RUN_STARTED_WITH_CONFIG: dict[str, Any] = {
    **RUN_STARTED,
    "config": {"model": "m", "tools": [{"name": "search"}], "stop": None},
    "configHash": HASH,
}
TRIAL_COMPLETED: dict[str, Any] = {
    **BASE,
    "type": "TrialCompleted",
    "caseId": "a",
    "trial": 1,
    "outcome": "pass",
    "scores": [{"name": "equals", "version": "1", "value": 1, "pass": True}],
    "durationMs": 1.5,
    "usage": {"inputTokens": 3, "outputTokens": 0},
    "metrics": {"latencyMs": 12.5},
}
RUN_COMPLETED: dict[str, Any] = {
    **BASE,
    "type": "RunCompleted",
    "summary": {
        "cases": {"pass": 1, "fail": 0},
        "checks": {"pass": 0},
        "ok": True,
        "durationMs": 3,
        "usage": {"inputTokens": 3, "outputTokens": 0},
    },
}


def changed(
    event: dict[str, Any], *path: str | int, to: Any = None, remove: bool = False
) -> dict[str, Any]:
    """A copy of the event with one value changed or removed."""
    result = copy.deepcopy(event)
    node: Any = result
    for part in path[:-1]:
        node = node[part]
    if remove:
        del node[path[-1]]
    else:
        node[path[-1]] = to
    return result


def test_accepts_events_that_match_the_schema() -> None:
    for event in (RUN_STARTED, TRIAL_COMPLETED, RUN_COMPLETED):
        assert event_problems(event) == []
        assert_valid_event(event)


def test_accepts_every_kind_of_event() -> None:
    events: list[dict[str, Any]] = [
        {**BASE, "type": "CaseStarted", "caseId": "a", "tags": ["x"]},
        {**BASE, "type": "TrialStarted", "caseId": "a", "trial": 1},
        {**BASE, "type": "AttachmentAdded", "caseId": "a", "trial": 1, "name": "n", "value": None},
        {
            **BASE,
            "type": "CaseCompleted",
            "caseId": "a",
            "outcome": "xfail",
            "reason": "bug",
            "passes": 0,
            "failures": 1,
            "errors": 0,
        },
        {**BASE, "type": "CheckCompleted", "name": "c", "outcome": "skip", "reason": "partial"},
        RUN_STARTED_WITH_CONFIG,
        {**RUN_STARTED_WITH_CONFIG, "config": {}},
        {**RUN_COMPLETED, "summary": {**RUN_COMPLETED["summary"], "stoppedBy": "tokenBudget"}},
        {**RUN_COMPLETED, "summary": {**RUN_COMPLETED["summary"], "stoppedBy": "signal"}},
        {**RUN_COMPLETED, "summary": {**RUN_COMPLETED["summary"], "stoppedBy": "error"}},
        changed(
            TRIAL_COMPLETED,
            "error",
            to={"name": "E", "message": "m", "cause": {"name": "C", "message": "n"}},
        ),
    ]
    for event in events:
        assert event_problems(event) == [], event["type"]


@pytest.mark.parametrize(
    ("event", "problem"),
    [
        (changed(RUN_STARTED, "labels", remove=True), "needs 'labels'"),
        (changed(RUN_STARTED, "schemaVersion", to=2), "must be 1"),
        (changed(RUN_STARTED, "schemaVersion", to=True), "must be 1"),
        (changed(RUN_STARTED, "runId", to=""), "at least 1 characters"),
        (changed(RUN_STARTED, "time", to="yesterday"), "must be a date-time"),
        (changed(RUN_STARTED, "time", to="2026-11-01T10:11:12.345"), "must be a date-time"),
        (changed(RUN_STARTED, "time", to="2026-13-45T10:11:12Z"), "must be a date-time"),
        (changed(RUN_STARTED, "dataset", "hash", to="sha256:abc"), "must match"),
        (changed(RUN_STARTED, "dataset", "size", to=-1), "must be >= 0"),
        (changed(RUN_STARTED, "dataset", "size", to=1.5), "must be integer"),
        (changed(RUN_STARTED, "policy", "trials", to=0), "must be >= 1"),
        (changed(RUN_STARTED, "policy", "verdict", to="mostly"), "matches none"),
        (changed(RUN_STARTED, "policy", "verdict", to={"atLeast": 0}), "must be >= 1"),
        (changed(RUN_STARTED, "policy", "earlyStop", to="yes"), "must be boolean"),
        (changed(RUN_STARTED_WITH_CONFIG, "config", to="model=m"), "must be object"),
        (changed(RUN_STARTED_WITH_CONFIG, "config", to=["m"]), "must be object"),
        (changed(RUN_STARTED_WITH_CONFIG, "configHash", to="sha256:abc"), "must match"),
        (changed(RUN_STARTED_WITH_CONFIG, "configHash", to=3), "must be string"),
        (changed(RUN_STARTED, "labels", "model", to=3), "must be string"),
        (changed(TRIAL_COMPLETED, "outcome", to="skip"), "one of"),
        (changed(TRIAL_COMPLETED, "scores", 0, "value", to=2), "must be <= 1"),
        (changed(TRIAL_COMPLETED, "scores", 0, "value", to=-0.5), "must be >= 0"),
        (changed(TRIAL_COMPLETED, "scores", 0, "pass", to=1), "must be boolean"),
        (changed(TRIAL_COMPLETED, "scores", 0, "pass", remove=True), "needs 'pass'"),
        (changed(TRIAL_COMPLETED, "durationMs", to=-1), "must be >= 0"),
        (changed(TRIAL_COMPLETED, "usage", "inputTokens", to=1.5), "must be integer"),
        (changed(TRIAL_COMPLETED, "metrics", "latencyMs", to="fast"), "must be number"),
        (changed(TRIAL_COMPLETED, "error", to={"name": "E"}), "needs 'message'"),
        (changed(TRIAL_COMPLETED, "traceId", to=3), "must be string"),
        (changed(RUN_COMPLETED, "summary", "cases", to={"bogus": 1}), "one of"),
        (changed(RUN_COMPLETED, "summary", "checks", to={"pass": -1}), "must be >= 0"),
        (changed(RUN_COMPLETED, "summary", "stoppedBy", to="other"), "one of"),
        (changed(RUN_COMPLETED, "summary", "ok", remove=True), "needs 'ok'"),
        ({**BASE, "type": "Unknown"}, "matches none"),
        ({**BASE}, "matches none"),
        ({"type": "RunCompleted", "summary": RUN_COMPLETED["summary"]}, "needs 'schemaVersion'"),
        ("not an object", "must be object"),
    ],
)
def test_refuses_what_the_schema_refuses(event: Any, problem: str) -> None:
    problems = event_problems(event)
    assert any(problem in text for text in problems), problems
    with pytest.raises(SchemaError):
        assert_valid_event(event)


def test_names_the_problems_of_the_kind_of_event_that_the_type_selects() -> None:
    problems = event_problems(changed(TRIAL_COMPLETED, "outcome", to="skip"))
    assert len(problems) == 1
    assert "$.outcome" in problems[0]


def test_a_boolean_is_not_a_number_or_an_integer() -> None:
    assert event_problems(changed(TRIAL_COMPLETED, "trial", to=True))
    assert event_problems(changed(TRIAL_COMPLETED, "durationMs", to=True))


def test_a_float_with_no_fraction_is_an_integer() -> None:
    assert event_problems(changed(TRIAL_COMPLETED, "trial", to=1.0)) == []


def test_does_not_accept_a_number_that_json_cannot_write() -> None:
    assert event_problems(changed(TRIAL_COMPLETED, "durationMs", to=float("nan")))
    assert event_problems(changed(TRIAL_COMPLETED, "durationMs", to=float("inf")))


def test_supports_the_span_limits_of_the_event_schema() -> None:
    span = {"name": "chat", "spanId": "one", "attributes": {}, "status": "ok"}
    event = changed(TRIAL_COMPLETED, "spans", to=[span])
    assert event_problems(event) == []
    assert validate_spans(event["spans"]) == (span,)
    assert (
        "at most 64 characters"
        in event_problems(changed(event, "spans", 0, "spanId", to="x" * 65))[0]
    )
    assert "at most 1000 items" in event_problems(changed(event, "spans", to=[span] * 1001))[0]


def test_cutoff_case_ids_must_be_distinct() -> None:
    assert_valid_event({**RUN_COMPLETED, "openCaseIds": ["a", "b"]})
    with pytest.raises(SchemaError, match=r"openCaseIds.*unique"):
        assert_valid_event({**RUN_COMPLETED, "openCaseIds": ["a", "a"]})


def test_raises_for_a_keyword_that_it_does_not_know() -> None:
    schema = Schema({"type": "object", "allOf": [{"required": ["a"]}]})
    with pytest.raises(NotImplementedError, match="allOf"):
        schema.problems({})


def test_every_keyword_of_the_event_schema_is_one_that_the_validator_supports() -> None:
    known = set(Schema({})._keywords) | Schema._ANNOTATIONS
    used: set[str] = set()

    def walk(node: Any) -> None:
        if not isinstance(node, dict):
            return
        for keyword, rule in node.items():
            used.add(keyword)
            if keyword in ("properties", "$defs"):
                for subschema in rule.values():
                    walk(subschema)
            elif keyword in ("items", "additionalProperties", "propertyNames"):
                walk(rule)
            elif keyword == "oneOf":
                for subschema in rule:
                    walk(subschema)

    walk(read_spec("schemas/events.schema.json"))
    assert used <= known, used - known


def test_the_schema_of_the_tests_is_the_one_in_the_spec_folder() -> None:
    assert EVENT_SCHEMA.problems(RUN_STARTED) == []
    assert (
        read_spec("schemas/events.schema.json")["$id"]
        == "https://evalmany.com/schemas/events/1.json"
    )
