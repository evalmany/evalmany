"""Validate the fields used by uploads, without requiring a full trial schedule."""

from __future__ import annotations

import math
from collections import Counter
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, NoReturn

from trialkit.core import ReadEvent, TrialCompleted, TrialStarted
from trialkit.core.util import describe_value, is_plain_object

_CASE_OUTCOMES = ("pass", "fail", "error", "skip", "xfail", "xpass")
_CHECK_OUTCOMES = ("pass", "fail", "error", "skip")


@dataclass(slots=True)
class _TrialEvidence:
    counts: Counter[str] = field(default_factory=Counter)
    completed: set[int] = field(default_factory=set)


def history_problem(events: Sequence[ReadEvent]) -> str | None:
    cases: dict[str, str] = {}
    checks: dict[str, str] = {}
    started: set[str] = set()
    trials: dict[str, _TrialEvidence] = {}
    try:
        for event in events:
            _check_event(event)
            if event["type"] == "CaseStarted":
                if event["caseId"] not in cases:
                    started.add(event["caseId"])
            elif event["type"] == "TrialStarted" or event["type"] == "TrialCompleted":
                _record_trial(trials, event, case_closed=event["caseId"] in cases)
            elif event["type"] == "CaseCompleted":
                _completion(cases, event["caseId"], event["outcome"], event["type"])
                _reconcile_case(
                    event, trials.get(event["caseId"]), started=event["caseId"] in started
                )
                trials.pop(event["caseId"], None)
                started.discard(event["caseId"])
            elif event["type"] == "CheckCompleted":
                _completion(checks, event["name"], event["outcome"], event["type"])
            if event["type"] == "RunCompleted":
                _reconcile("cases", event["summary"]["cases"], cases, _CASE_OUTCOMES)
                _reconcile("checks", event["summary"]["checks"], checks, _CHECK_OUTCOMES)
                _reconcile_trials(trials)
    except ValueError as error:
        return str(error)
    return None


def _record_trial(
    trials: dict[str, _TrialEvidence],
    event: TrialStarted | TrialCompleted,
    *,
    case_closed: bool,
) -> None:
    case_id = event["caseId"]
    if case_closed:
        raise ValueError(
            f"{event['type']} after CaseCompleted for {describe_value(case_id)}; "
            "restore an intact history"
        )
    evidence = trials.get(case_id)
    if evidence is None:
        evidence = _TrialEvidence()
        trials[case_id] = evidence
    if event["type"] == "TrialCompleted":
        number = event["trial"]
        if number in evidence.completed:
            raise ValueError(
                f"duplicate TrialCompleted trial {number} for {describe_value(case_id)}; "
                "restore an intact history"
            )
        evidence.completed.add(number)
        evidence.counts[event["outcome"]] += 1


def _reconcile_trials(trials: dict[str, _TrialEvidence]) -> None:
    for case_id, evidence in trials.items():
        if evidence.completed:
            raise ValueError(
                f"RunCompleted: missing CaseCompleted for {describe_value(case_id)} "
                "with observed TrialCompleted events; restore an intact history"
            )


def _reconcile_case(event: Any, evidence: _TrialEvidence | None, *, started: bool) -> None:
    identifier = describe_value(event["caseId"])
    if not started and (event["outcome"] != "skip" or evidence is not None):
        raise ValueError(
            f"CaseCompleted for {identifier} has no CaseStarted; restore an intact history"
        )
    for name, outcome in (("passes", "pass"), ("failures", "fail"), ("errors", "error")):
        observed = evidence.counts[outcome] if evidence is not None else 0
        if event[name] != observed:
            raise ValueError(
                f"CaseCompleted.{name} for {identifier} is {event[name]}, but observed "
                f"{observed} {outcome} TrialCompleted events; restore an intact history"
            )
    if event["outcome"] in ("pass", "fail") and event["passes"] + event["failures"] == 0:
        raise ValueError(
            f"CaseCompleted for {identifier} has no counted TrialCompleted verdict; "
            "restore an intact history"
        )


def _completion(seen: dict[str, str], identifier: str, outcome: str, kind: str) -> None:
    if identifier in seen:
        raise ValueError(
            f"duplicate {kind} for {describe_value(identifier)}; restore an intact history"
        )
    seen[identifier] = outcome


def _reconcile(
    kind: str, summary: dict[str, int], seen: dict[str, str], outcomes: tuple[str, ...]
) -> None:
    counts = Counter(seen.values())
    for outcome in outcomes:
        expected, actual = summary.get(outcome, 0), counts[outcome]
        if expected != actual:
            raise ValueError(
                f"RunCompleted: summary.{kind}.{outcome} is {expected}, but observed {actual} "
                "distinct completions; restore an intact history"
            )


def _invalid(path: str, value: object, expected: str) -> NoReturn:
    raise ValueError(
        f"{path} must be {expected}, got {describe_value(value)}; restore an intact history"
    )


def _object(value: Any, path: str) -> Mapping[str, Any]:
    if not is_plain_object(value):
        _invalid(path, value, "an object")
    return value


def _text(value: object, path: str) -> None:
    if not isinstance(value, str):
        _invalid(path, value, "a string")


def _number(value: Any, path: str, *, integer: bool = False) -> None:
    if (
        not isinstance(value, int | float)
        or isinstance(value, bool)
        or not math.isfinite(value)
        or value < 0
        or (integer and not float(value).is_integer())
    ):
        _invalid(path, value, "a nonnegative integer" if integer else "a nonnegative finite number")


def _flag(value: object, path: str) -> None:
    if not isinstance(value, bool):
        _invalid(path, value, "a boolean")


def _outcome(value: Any, path: str, allowed: tuple[str, ...]) -> None:
    if not isinstance(value, str) or value not in allowed:
        _invalid(path, value, " | ".join(allowed))


def _check_event(event: Any) -> None:
    path = event["type"]
    _text(event["time"], f"{path}.time")
    if path == "RunStarted":
        _check_start(event, path)
    elif path == "CaseStarted":
        _text(event["caseId"], f"{path}.caseId")
        if not isinstance(event["tags"], list):
            _invalid(f"{path}.tags", event["tags"], "an array of strings")
        for value in event["tags"]:
            _text(value, f"{path}.tags")
    elif path == "TrialStarted":
        _text(event["caseId"], f"{path}.caseId")
        _number(event["trial"], f"{path}.trial", integer=True)
    elif path == "TrialCompleted":
        _check_trial(event, path)
    elif path == "CaseCompleted":
        _text(event["caseId"], f"{path}.caseId")
        _outcome(event["outcome"], f"{path}.outcome", _CASE_OUTCOMES)
        for key in ("passes", "failures", "errors"):
            _number(event[key], f"{path}.{key}", integer=True)
    elif path == "CheckCompleted":
        _text(event["name"], f"{path}.name")
        _outcome(event["outcome"], f"{path}.outcome", _CHECK_OUTCOMES)
    elif path == "RunCompleted":
        _check_summary(_object(event["summary"], f"{path}.summary"), f"{path}.summary")


def _check_start(event: Any, path: str) -> None:
    _text(event["evalName"], f"{path}.evalName")
    dataset = _object(event["dataset"], f"{path}.dataset")
    for key in ("id", "hash"):
        _text(dataset.get(key), f"{path}.dataset.{key}")
    library = _object(event["library"], f"{path}.library")
    for key in ("name", "version"):
        _text(library.get(key), f"{path}.library.{key}")
    policy = _object(event["policy"], f"{path}.policy")
    for key in ("trials", "errorRetries"):
        _number(policy.get(key), f"{path}.policy.{key}", integer=True)
    _flag(policy.get("earlyStop"), f"{path}.policy.earlyStop")
    verdict = policy.get("verdict")
    if is_plain_object(verdict):
        _number(verdict.get("atLeast"), f"{path}.policy.verdict.atLeast", integer=True)
    else:
        _outcome(verdict, f"{path}.policy.verdict", ("all", "majority"))
    for key, value in _object(event["labels"], f"{path}.labels").items():
        _text(value, f"{path}.labels.{key}")
    if "configHash" in event:
        _text(event["configHash"], f"{path}.configHash")


def _check_trial(event: Any, path: str) -> None:
    _text(event["caseId"], f"{path}.caseId")
    _number(event["trial"], f"{path}.trial", integer=True)
    _outcome(event["outcome"], f"{path}.outcome", ("pass", "fail", "error"))
    if not isinstance(event["scores"], list):
        _invalid(f"{path}.scores", event["scores"], "an array")
    for value in event["scores"]:
        score = _object(value, f"{path}.scores")
        for key in ("name", "version"):
            _text(score.get(key), f"{path}.scores.{key}")
        _number(score.get("value"), f"{path}.scores.value")
        _flag(score.get("pass"), f"{path}.scores.pass")
        if "reason" in score:
            _text(score["reason"], f"{path}.scores.reason")
    if "traceId" in event:
        _text(event["traceId"], f"{path}.traceId")
    error = event.get("error")
    while error is not None:
        info = _object(error, f"{path}.error")
        for key in ("name", "message"):
            _text(info.get(key), f"{path}.error.{key}")
        if "stack" in info:
            _text(info["stack"], f"{path}.error.stack")
        error = info.get("cause")


def _check_summary(summary: Mapping[str, Any], path: str) -> None:
    _flag(summary.get("ok"), f"{path}.ok")
    for kind in ("cases", "checks"):
        for key, value in _object(summary.get(kind), f"{path}.{kind}").items():
            _number(value, f"{path}.{kind}.{key}", integer=True)
    if "stoppedBy" in summary:
        _text(summary["stoppedBy"], f"{path}.stoppedBy")
    reported = summary.get("usage")
    if reported is None:
        return
    usage = _object(reported, f"{path}.usage")
    for key in ("inputTokens", "outputTokens", "cachedInputTokens", "reasoningTokens", "cost"):
        value = usage.get(key)
        if value is not None:
            _number(value, f"{path}.usage.{key}", integer=key != "cost")
