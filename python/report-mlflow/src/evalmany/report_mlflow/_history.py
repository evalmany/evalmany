"""Validate the fields used by uploads, without requiring a full trial schedule."""

from __future__ import annotations

import math
from collections import Counter
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Literal, NoReturn, NotRequired, TypedDict, cast

from evalmany.core import ReadEvent, ScoreEvent
from evalmany.core.internal import parse_time
from evalmany.core.util import describe_value, is_plain_object

CASE_OUTCOMES = ("pass", "fail", "error", "skip", "xfail", "xpass")
CHECK_OUTCOMES = ("pass", "fail", "error", "skip")


class _Time(TypedDict):
    runId: str
    time: str


class _Dataset(TypedDict):
    id: str
    hash: str


class _Library(TypedDict):
    name: str
    version: str


class _AtLeast(TypedDict):
    atLeast: float


class _Policy(TypedDict):
    trials: float
    earlyStop: bool
    errorRetries: float
    verdict: Literal["all", "majority"] | _AtLeast


class HistoryStart(_Time):
    type: Literal["RunStarted"]
    evalName: str
    dataset: _Dataset
    library: _Library
    labels: dict[str, str]
    policy: _Policy
    configHash: NotRequired[str]


class HistoryCaseStart(_Time):
    type: Literal["CaseStarted"]
    caseId: str
    tags: list[str]


class HistoryError(TypedDict):
    name: str
    message: str
    stack: NotRequired[str]


class HistoryTrial(_Time):
    type: Literal["TrialCompleted"]
    caseId: str
    trial: float
    outcome: Literal["pass", "fail", "error"]
    scores: list[ScoreEvent]
    traceId: NotRequired[str]
    error: NotRequired[HistoryError | None]


class HistoryCase(_Time):
    type: Literal["CaseCompleted"]
    caseId: str
    outcome: Literal["pass", "fail", "error", "skip", "xfail", "xpass"]
    passes: float
    failures: float
    errors: float


class _Usage(TypedDict, total=False):
    inputTokens: float | None
    outputTokens: float | None
    cachedInputTokens: float | None
    reasoningTokens: float | None
    cost: float | None


class _Summary(TypedDict):
    cases: dict[str, float]
    checks: dict[str, float]
    ok: bool
    stoppedBy: NotRequired[str]
    usage: NotRequired[_Usage | None]


class HistoryEnd(_Time):
    type: Literal["RunCompleted"]
    summary: _Summary
    openCaseIds: NotRequired[list[str]]


HistoryEvent = HistoryStart | HistoryCaseStart | HistoryTrial | HistoryCase | HistoryEnd


class _TrialStart(TypedDict):
    type: Literal["TrialStarted"]
    caseId: str
    trial: float


class _Check(TypedDict):
    type: Literal["CheckCompleted"]
    name: str
    outcome: str


@dataclass(slots=True)
class _TrialEvidence:
    counts: Counter[str] = field(default_factory=Counter)
    completed: set[float] = field(default_factory=set)


def history_records(events: Sequence[ReadEvent]) -> list[HistoryEvent] | str:
    """Preflight one complete run before returning its ingestion records."""
    cases: dict[str, str] = {}
    checks: dict[str, str] = {}
    started: set[str] = set()
    trials: dict[str, _TrialEvidence] = {}
    accepted: list[HistoryEvent] = []
    try:
        for raw in events:
            event = _check_event(raw)
            if event is None:
                continue
            if event["type"] == "CaseStarted" and event["caseId"] not in cases:
                started.add(event["caseId"])
            if event["type"] == "TrialStarted" or event["type"] == "TrialCompleted":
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
            elif event["type"] == "RunCompleted":
                _reconcile("cases", event["summary"]["cases"], cases, CASE_OUTCOMES)
                _reconcile("checks", event["summary"]["checks"], checks, CHECK_OUTCOMES)
                _reconcile_trials(trials, started, event.get("openCaseIds"))
            if event["type"] != "TrialStarted" and event["type"] != "CheckCompleted":
                accepted.append(event)
    except ValueError as error:
        return str(error)
    return accepted


def _record_trial(
    trials: dict[str, _TrialEvidence],
    event: _TrialStart | HistoryTrial,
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


def _reconcile_trials(
    trials: dict[str, _TrialEvidence], started: set[str], open_case_ids: list[str] | None
) -> None:
    path = "RunCompleted.openCaseIds"
    if open_case_ids is not None:
        for case_id in open_case_ids:
            if case_id not in started:
                _invalid(path, case_id, "a distinct open CaseStarted id")
            started.remove(case_id)
            trials.pop(case_id, None)
        if started:
            raise ValueError(
                f"{path} is missing {describe_value(min(started))}; restore an intact history"
            )
    for case_id, evidence in trials.items():
        if evidence.completed:
            raise ValueError(
                f"RunCompleted: missing CaseCompleted for {describe_value(case_id)} "
                "with observed TrialCompleted events; restore an intact history"
            )


def _reconcile_case(event: HistoryCase, evidence: _TrialEvidence | None, *, started: bool) -> None:
    identifier = describe_value(event["caseId"])
    if not started and (event["outcome"] != "skip" or evidence is not None):
        raise ValueError(
            f"CaseCompleted for {identifier} has no CaseStarted; restore an intact history"
        )
    for name, outcome, count in (
        ("passes", "pass", event["passes"]),
        ("failures", "fail", event["failures"]),
        ("errors", "error", event["errors"]),
    ):
        observed = evidence.counts[outcome] if evidence is not None else 0
        if count != observed:
            raise ValueError(
                f"CaseCompleted.{name} for {identifier} is {count}, but observed "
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
    kind: str, summary: Mapping[str, float], seen: dict[str, str], outcomes: tuple[str, ...]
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


def _object(value: object, path: str) -> Mapping[str, object]:
    if not is_plain_object(value):
        _invalid(path, value, "an object")
    return value


def _text(value: object, path: str) -> None:
    if not isinstance(value, str):
        _invalid(path, value, "a string")


def _event_time(value: object, path: str) -> None:
    if not isinstance(value, str) or parse_time(value) is None:
        _invalid(path, value, "an RFC 3339 time with Z or an offset, as 2026-11-01T10:00:00Z")


def _texts(value: object, path: str) -> None:
    if not isinstance(value, list):
        _invalid(path, value, "an array of strings")
    for item in value:
        _text(item, path)


def _number(value: object, path: str, *, integer: bool = False) -> None:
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


def _outcome(value: object, path: str, allowed: tuple[str, ...]) -> None:
    if not isinstance(value, str) or value not in allowed:
        _invalid(path, value, " | ".join(allowed))


def _check_event(event: ReadEvent) -> HistoryEvent | _Check | _TrialStart | None:
    path = event["type"]
    _event_time(event.get("time"), f"{path}.time")
    if path == "RunStarted":
        _check_start(event, path)
        return cast("HistoryStart", event)
    if path in ("CaseStarted", "TrialStarted", "CaseCompleted"):
        return _check_case_event(event, path)
    if path == "TrialCompleted":
        _check_trial(event, path)
        return cast("HistoryTrial", event)
    if path == "CheckCompleted":
        _text(event.get("name"), f"{path}.name")
        _outcome(event.get("outcome"), f"{path}.outcome", CHECK_OUTCOMES)
        return cast("_Check", event)
    if path == "RunCompleted":
        _check_summary(_object(event.get("summary"), f"{path}.summary"), f"{path}.summary")
        if "openCaseIds" in event:
            _texts(event.get("openCaseIds"), f"{path}.openCaseIds")
        return cast("HistoryEnd", event)
    return None


def _check_case_event(event: ReadEvent, path: str) -> HistoryCaseStart | _TrialStart | HistoryCase:
    _text(event.get("caseId"), f"{path}.caseId")
    if path == "CaseStarted":
        _texts(event.get("tags"), f"{path}.tags")
        return cast("HistoryCaseStart", event)
    if path == "TrialStarted":
        _number(event.get("trial"), f"{path}.trial", integer=True)
        return cast("_TrialStart", event)
    _outcome(event.get("outcome"), f"{path}.outcome", CASE_OUTCOMES)
    for key in ("passes", "failures", "errors"):
        _number(event.get(key), f"{path}.{key}", integer=True)
    return cast("HistoryCase", event)


def _check_start(event: Mapping[str, object], path: str) -> None:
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


def _check_trial(event: Mapping[str, object], path: str) -> None:
    _text(event["caseId"], f"{path}.caseId")
    _number(event["trial"], f"{path}.trial", integer=True)
    _outcome(event["outcome"], f"{path}.outcome", ("pass", "fail", "error"))
    scores = event["scores"]
    if not isinstance(scores, list):
        _invalid(f"{path}.scores", scores, "an array")
    for value in scores:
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


def _check_summary(summary: Mapping[str, object], path: str) -> None:
    _flag(summary.get("ok"), f"{path}.ok")
    for kind, outcomes in (("cases", CASE_OUTCOMES), ("checks", CHECK_OUTCOMES)):
        for key, value in _object(summary.get(kind), f"{path}.{kind}").items():
            _outcome(key, f"{path}.{kind}.{key}", outcomes)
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
