"""The events of a run, the reporter protocol, and the bus that sends events to reporters.

An event is a plain `dict` with the keys of `spec/schemas/events.schema.json`, so the JSON Lines
record of a Python run is the same as the one of a TypeScript run. The `TypedDict` classes are for
type checkers only.
"""

from __future__ import annotations

import asyncio
import inspect
from collections.abc import Awaitable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal, NotRequired, Protocol, TypedDict, cast

from trialkit.core.definitions import AtLeast, TrialPolicy
from trialkit.core.errors import to_error_info
from trialkit.core.results import ErrorInfo, RunSummary, Score, TokenUsage, TrialResult

# Bump on a breaking change to an event shape. Adding an optional field is not breaking.
SCHEMA_VERSION = 1


class UsageEvent(TypedDict, total=False):
    inputTokens: int
    outputTokens: int


class ErrorEvent(TypedDict):
    name: str
    message: str
    stack: NotRequired[str]
    cause: NotRequired[ErrorEvent]


# `pass` is a keyword in Python, so this class has no class syntax.
ScoreEvent = TypedDict(
    "ScoreEvent",
    {
        "name": str,
        "version": str,
        "value": float,
        "pass": bool,
        "reason": NotRequired[str],
        "data": NotRequired[Any],
    },
)


class AtLeastEvent(TypedDict):
    atLeast: int


class PolicyEvent(TypedDict):
    attempts: int
    verdict: Literal["all", "majority"] | AtLeastEvent
    earlyStop: bool
    errorRetries: int


class DatasetEvent(TypedDict):
    id: str
    hash: str
    size: int


class LibraryEvent(TypedDict):
    name: str
    version: str


class SummaryEvent(TypedDict):
    cases: dict[str, int]
    checks: dict[str, int]
    ok: bool
    durationMs: float
    usage: NotRequired[UsageEvent]
    stoppedBy: NotRequired[Literal["tokenBudget", "signal"]]


class _EventBase(TypedDict):
    schemaVersion: int
    runId: str
    # ISO 8601, in UTC, with milliseconds: `2026-11-01T10:11:12.345Z`.
    time: str


class RunStarted(_EventBase):
    type: Literal["RunStarted"]
    evalName: str
    dataset: DatasetEvent
    library: LibraryEvent
    policy: PolicyEvent
    labels: dict[str, str]


class CaseStarted(_EventBase):
    type: Literal["CaseStarted"]
    caseId: str
    tags: list[str]


class TrialStarted(_EventBase):
    type: Literal["TrialStarted"]
    caseId: str
    attempt: int


class TrialCompleted(_EventBase):
    type: Literal["TrialCompleted"]
    caseId: str
    attempt: int
    outcome: Literal["pass", "fail", "error"]
    scores: list[ScoreEvent]
    durationMs: float
    usage: NotRequired[UsageEvent]
    metrics: NotRequired[dict[str, float]]
    error: NotRequired[ErrorEvent]
    traceId: NotRequired[str]


class AttachmentAdded(_EventBase):
    type: Literal["Attachment"]
    caseId: str
    attempt: int
    name: str
    # A JSON value. `None` is `null`.
    value: Any


class CaseCompleted(_EventBase):
    type: Literal["CaseCompleted"]
    caseId: str
    outcome: Literal["pass", "fail", "error", "skip", "xfail", "xpass"]
    reason: NotRequired[str]
    passes: int
    failures: int
    errors: int


class CheckCompleted(_EventBase):
    type: Literal["CheckCompleted"]
    name: str
    outcome: Literal["pass", "fail", "error", "skip"]
    value: NotRequired[float]
    reason: NotRequired[str]
    data: NotRequired[Any]


class RunCompleted(_EventBase):
    type: Literal["RunCompleted"]
    summary: SummaryEvent


Event = (
    RunStarted
    | CaseStarted
    | TrialStarted
    | TrialCompleted
    | AttachmentAdded
    | CaseCompleted
    | CheckCompleted
    | RunCompleted
)


class Reporter(Protocol):
    """Receives the events of a run.

    `on_event` may be a function or a coroutine function. A reporter may also have a `close()`
    method, also a function or a coroutine function: each run calls it once, after the last event of
    the run. A reporter that several runs share gets one call per run. Do not modify an event: the
    reporters of a run share it.
    """

    def on_event(self, event: Event) -> Awaitable[None] | None: ...


def error_event(error: ErrorInfo) -> ErrorEvent:
    event: ErrorEvent = {"name": error.name, "message": error.message}
    if error.stack is not None:
        event["stack"] = error.stack
    if error.cause is not None:
        event["cause"] = error_event(error.cause)
    return event


def usage_event(usage: TokenUsage) -> UsageEvent:
    return {"inputTokens": usage.input_tokens, "outputTokens": usage.output_tokens}


def score_event(score: Score) -> ScoreEvent:
    event: ScoreEvent = {
        "name": score.name,
        "version": score.version,
        "value": score.value,
        "pass": score.passed,
    }
    if score.reason is not None:
        event["reason"] = score.reason
    if score.data is not None:
        event["data"] = score.data
    return event


def policy_event(policy: TrialPolicy) -> PolicyEvent:
    verdict = policy.verdict
    return {
        "attempts": policy.attempts,
        "verdict": {"atLeast": verdict.n} if isinstance(verdict, AtLeast) else verdict,
        "earlyStop": policy.early_stop,
        "errorRetries": policy.error_retries,
    }


def trial_event_fields(trial: TrialResult) -> dict[str, Any]:
    """The fields of a `TrialCompleted` event: the trial without its attachments."""
    fields: dict[str, Any] = {
        "attempt": trial.attempt,
        "outcome": trial.outcome,
        "scores": [score_event(score) for score in trial.scores],
        "durationMs": trial.duration_ms,
    }
    if trial.error is not None:
        fields["error"] = error_event(trial.error)
    if trial.usage is not None:
        fields["usage"] = usage_event(trial.usage)
    if trial.metrics is not None:
        fields["metrics"] = dict(trial.metrics)
    if trial.trace_id is not None:
        fields["traceId"] = trial.trace_id
    return fields


def summary_event(summary: RunSummary) -> SummaryEvent:
    event: SummaryEvent = {
        "cases": {outcome: count for outcome, count in summary.cases.items()},
        "checks": {outcome: count for outcome, count in summary.checks.items()},
        "ok": summary.ok,
        "durationMs": summary.duration_ms,
        "usage": usage_event(summary.usage),
    }
    if summary.stopped_by is not None:
        event["stoppedBy"] = summary.stopped_by
    return event


@dataclass(slots=True)
class _Delivery:
    reporter: Reporter
    # The last task that delivers an event to this reporter. The next one waits for it.
    tail: asyncio.Future[None] | None = None
    failed: bool = False


class EventBus:
    """Sends events to reporters.

    Each reporter gets the events in order, but the run does not wait for a slow reporter. A
    reporter that raises is recorded once and gets no more events. It is still closed, and a second
    error from its `close()` is not recorded. The error of a reporter never changes an outcome.
    """

    def __init__(self, run_id: str, reporters: Sequence[Reporter]) -> None:
        self._run_id = run_id
        self._deliveries = [_Delivery(reporter) for reporter in reporters]
        self._errors: list[ErrorInfo] = []
        self._closed = False

    def emit(self, fields: Mapping[str, Any]) -> None:
        """Sends the event to every reporter. After `close()`, events are dropped."""
        if self._closed:
            return
        event = cast(
            "Event",
            {"schemaVersion": SCHEMA_VERSION, "runId": self._run_id, "time": _now(), **fields},
        )
        for delivery in self._deliveries:
            delivery.tail = asyncio.ensure_future(self._deliver(delivery, delivery.tail, event))

    async def close(self) -> tuple[ErrorInfo, ...]:
        """Waits for every reporter, closes them, and returns the errors that they raised."""
        self._closed = True
        await asyncio.gather(*(self._close(delivery) for delivery in self._deliveries))
        return tuple(self._errors)

    async def _deliver(
        self, delivery: _Delivery, previous: asyncio.Future[None] | None, event: Event
    ) -> None:
        if previous is not None:
            await previous
        if delivery.failed:
            return
        try:
            result = delivery.reporter.on_event(event)
            if inspect.isawaitable(result):
                await result
        except Exception as error:
            self._fail(delivery, error)

    async def _close(self, delivery: _Delivery) -> None:
        if delivery.tail is not None:
            await delivery.tail
        try:
            close = getattr(delivery.reporter, "close", None)
            if close is not None:
                result = close()
                if inspect.isawaitable(result):
                    await result
        except Exception as error:
            self._fail(delivery, error)

    def _fail(self, delivery: _Delivery, error: Exception) -> None:
        """Records the first error of a reporter. A reporter that failed adds no second error."""
        if delivery.failed:
            return
        delivery.failed = True
        self._errors.append(to_error_info(error))


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
