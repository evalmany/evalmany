"""The events of a run, the reporter protocol, and the bus that sends events to reporters.

An event is a plain `dict` with the keys of `spec/schemas/events.schema.json`, so the JSON Lines
record of a Python run is the same as the one of a TypeScript run. The `TypedDict` classes are for
type checkers only.
"""

from __future__ import annotations

import asyncio
import contextlib
import functools
import inspect
import threading
from collections import deque
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from time import perf_counter_ns, time_ns
from typing import Any, Literal, NotRequired, Protocol, TypedDict, cast

from evalmany.core._definitions import AtLeast
from evalmany.core._errors import to_error_info
from evalmany.core._policy import TrialPolicy
from evalmany.core._results import (
    ErrorInfo,
    RunSummary,
    Score,
    StoppedBy,
    TokenUsage,
    TrialResult,
    UsageBy,
    detach,
)
from evalmany.core._spans import Span
from evalmany.core._util import (
    _cancel_task,
    _DaemonWorker,
    call_function,
    call_in_thread,
    error_message,
    retrieve_exception,
)

# The process clock, as performance.timeOrigin + performance.now() is in TypeScript.
_TIME_ORIGIN_NS = time_ns() - perf_counter_ns()
# Bump on a breaking change to an event shape. Adding an optional field is not breaking.
SCHEMA_VERSION = 1


class UsageEvent(TypedDict, total=False):
    inputTokens: int
    outputTokens: int
    cachedInputTokens: int
    reasoningTokens: int
    cost: float


class UsageByEvent(TypedDict, total=False):
    task: UsageEvent
    scorers: UsageEvent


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
    trials: int
    verdict: Literal["all", "majority"] | AtLeastEvent
    earlyStop: bool
    errorRetries: int


class DatasetEvent(TypedDict):
    id: str
    hash: str
    size: int


class SampleEvent(TypedDict):
    cases: int
    seed: str
    total: int
    ids: list[str]


class LibraryEvent(TypedDict):
    name: str
    version: str


class RunErrorEvent(TypedDict):
    errorClass: Literal["misuse"]
    message: str


class SummaryEvent(TypedDict):
    cases: dict[str, int]
    checks: dict[str, int]
    ok: bool
    durationMs: float
    usage: NotRequired[UsageEvent]
    usageBy: NotRequired[UsageByEvent]
    stoppedBy: NotRequired[StoppedBy]
    error: NotRequired[RunErrorEvent]


class _EventBase(TypedDict):
    schemaVersion: int
    runId: str
    # ISO 8601, in UTC, with milliseconds: `2026-11-01T10:11:12.345Z`.
    time: str


class RunStarted(_EventBase):
    type: Literal["RunStarted"]
    form: NotRequired[Literal["definition", "test"]]
    evalName: str
    dataset: DatasetEvent
    library: LibraryEvent
    policy: PolicyEvent
    labels: dict[str, str]
    # The rule of `sample`, the size of the dataset and the ids of the kept cases. Present when the
    # run was given a `sample`, also when no case was dropped.
    sample: NotRequired[SampleEvent]
    # The config that the run was given, and `sha256:<hex>` of its canonical JSON. Both are there
    # or neither is: a run with no config has neither.
    config: NotRequired[dict[str, Any]]
    configHash: NotRequired[str]


class CaseStarted(_EventBase):
    type: Literal["CaseStarted"]
    caseId: str
    tags: list[str]


class TrialStarted(_EventBase):
    type: Literal["TrialStarted"]
    caseId: str
    trial: int


class TrialCompleted(_EventBase):
    type: Literal["TrialCompleted"]
    caseId: str
    trial: int
    outcome: Literal["pass", "fail", "error"]
    scores: list[ScoreEvent]
    durationMs: float
    usage: NotRequired[UsageEvent]
    usageBy: NotRequired[UsageByEvent]
    metrics: NotRequired[dict[str, float]]
    error: NotRequired[ErrorEvent]
    errorClass: NotRequired[Literal["infrastructure", "misuse"]]
    traceId: NotRequired[str]
    spans: NotRequired[list[Span]]


class AttachmentAdded(_EventBase):
    type: Literal["AttachmentAdded"]
    caseId: str
    trial: int
    name: str
    # A JSON value. `None` is `null`.
    value: Any


class RunnerTest(TypedDict):
    runner: Literal["vitest", "jest", "node-test", "pytest"]
    file: str
    name: str
    ancestors: NotRequired[list[str]]
    exact: NotRequired[bool]
    selectorMatches: NotRequired[int]


class CaseCompleted(_EventBase):
    type: Literal["CaseCompleted"]
    caseId: str
    outcome: Literal["pass", "fail", "error", "skip", "xfail", "xpass"]
    reason: NotRequired[str]
    passes: int
    failures: int
    errors: int
    # The tags of a sampled case that completed without a `CaseStarted` event.
    tags: NotRequired[list[str]]
    # `sha256:` and the SHA-256 of the canonical JSON of the input, when the case ran and its input
    # is known.
    inputHash: NotRequired[str]
    test: NotRequired[RunnerTest]


class CheckCompleted(_EventBase):
    type: Literal["CheckCompleted"]
    name: str
    outcome: Literal["pass", "fail", "error", "skip"]
    value: NotRequired[float]
    reason: NotRequired[str]
    errorClass: NotRequired[Literal["infrastructure", "misuse"]]
    data: NotRequired[Any]


class RunCompleted(_EventBase):
    type: Literal["RunCompleted"]
    summary: SummaryEvent
    openCaseIds: NotRequired[list[str]]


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
    event: UsageEvent = {
        "inputTokens": usage.input_tokens or 0,
        "outputTokens": usage.output_tokens or 0,
    }
    if usage.cached_input_tokens is not None:
        event["cachedInputTokens"] = usage.cached_input_tokens
    if usage.reasoning_tokens is not None:
        event["reasoningTokens"] = usage.reasoning_tokens
    if usage.cost is not None:
        event["cost"] = usage.cost
    return event


def usage_by_event(usage: UsageBy) -> UsageByEvent:
    event: UsageByEvent = {}
    if usage.task is not None:
        event["task"] = usage_event(usage.task)
    if usage.scorers is not None:
        event["scorers"] = usage_event(usage.scorers)
    return event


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
        "trials": policy.trials,
        "verdict": {"atLeast": verdict.n} if isinstance(verdict, AtLeast) else verdict,
        "earlyStop": policy.early_stop,
        "errorRetries": policy.error_retries,
    }


def trial_event_fields(trial: TrialResult) -> dict[str, Any]:
    """The fields of a `TrialCompleted` event: the trial without its attachments."""
    fields: dict[str, Any] = {
        "trial": trial.trial,
        "outcome": trial.outcome,
        "scores": [score_event(score) for score in trial.scores],
        "durationMs": trial.duration_ms,
    }
    if trial.error is not None:
        fields["error"] = error_event(trial.error)
    if trial.error_class is not None:
        fields["errorClass"] = trial.error_class
    if trial.usage is not None:
        fields["usage"] = usage_event(trial.usage)
    if trial.usage_by is not None:
        fields["usageBy"] = usage_by_event(trial.usage_by)
    if trial.metrics is not None:
        fields["metrics"] = trial.metrics
    if trial.trace_id is not None:
        fields["traceId"] = trial.trace_id
    if trial.spans:
        fields["spans"] = list(trial.spans)
    return fields


def summary_event(summary: RunSummary) -> SummaryEvent:
    event: SummaryEvent = {
        "cases": cast("dict[str, int]", summary.cases),
        "checks": cast("dict[str, int]", summary.checks),
        "ok": summary.ok,
        "durationMs": summary.duration_ms,
        "usage": usage_event(summary.usage),
    }
    if summary.usage_by is not None:
        event["usageBy"] = usage_by_event(summary.usage_by)
    if summary.stopped_by is not None:
        event["stoppedBy"] = summary.stopped_by
    if summary.error is not None:
        event["error"] = {"errorClass": summary.error.error_class, "message": summary.error.message}
    return event


@dataclass(slots=True)
class _Delivery:
    reporter: Reporter
    # The last task that delivers an event to this reporter. The next one waits for it.
    tail: asyncio.Task[None] | None = None
    pending: set[asyncio.Future[None]] = field(default_factory=set)
    failed: bool = False


class EventBus:
    """Sends events to reporters.

    Each reporter gets the events in order, but the run does not wait for a slow reporter. A
    reporter that raises is recorded once and gets no more events. It is still closed, and a second
    error from its `close()` is not recorded. The error of a reporter never changes an outcome.

    `emit` is safe to call from any thread. Async reporter methods run on the event loop;
    synchronous callbacks share one daemon worker per run, in reporter list order.
    `RunCompleted` is the last event: the bus drops every later event, from any thread.
    Once finalization begins, the bus accepts only new check and terminal events.
    """

    def __init__(self, run_id: str, reporters: Sequence[Reporter]) -> None:
        self._run_id = run_id
        self._deliveries = [_Delivery(reporter) for reporter in reporters]
        self._errors: list[ErrorInfo] = []
        self._closed = False
        self._finishing = False
        self._loop = asyncio.get_running_loop()
        self._worker: _DaemonWorker | None = None
        # The events that `emit` took and no task delivers yet, in the order of the `emit` calls.
        # The lock keeps "take or drop" and "put in line" in one step, so that no event gets in line
        # after `RunCompleted`. Only the thread of the loop takes events out.
        self._lock = threading.Lock()
        self._pending: deque[Event | tuple[Event, Callable[[Event], Event]]] = deque()

    @property
    def has_reporters(self) -> bool:
        return bool(self._deliveries)

    def finish_work(self) -> None:
        """Stop accepting work events without dropping any events already queued."""
        with self._lock:
            self._finishing = True

    def emit(
        self,
        fields: Mapping[str, Any],
        *,
        origin: float | None = None,
        transform: Callable[[Event], Event] | None = None,
    ) -> None:
        """Sends the event to every reporter. After `RunCompleted` or `close()`, events are dropped.

        From another thread, the event goes to the reporters as soon as the loop is free. An event
        that the loop thread emits right after goes after it, never before.
        A transform runs on the loop before delivery, never inline in an attachment recorder.
        """
        kind = fields["type"]
        work = kind not in ("CheckCompleted", "RunCompleted")
        if self._closed or (work and self._finishing):
            return
        event = cast(
            "Event",
            {
                "schemaVersion": SCHEMA_VERSION,
                "runId": self._run_id,
                "time": _now(origin),
                **fields,
            },
        )
        with self._lock:
            if self._closed or (work and self._finishing):
                return
            self._pending.append(event if transform is None else (event, transform))
            if kind == "RunCompleted":
                self._closed = True
        if transform is None and self._on_loop():
            self.flush_pending()
        else:
            # A closed loop raises: the run is over, and nobody reads the event.
            with contextlib.suppress(RuntimeError):
                self._loop.call_soon_threadsafe(self.flush_pending)

    async def close(self, timeout_ms: int = 120_000) -> tuple[ErrorInfo, ...]:
        """Close each reporter within its timeout and return the errors they raised."""
        with self._lock:
            self._closed = True
        # The events that a thread emitted before this point are in line: hand them over first.
        self.flush_pending()
        try:
            await asyncio.gather(
                *(self._close_bounded(delivery, timeout_ms) for delivery in self._deliveries)
            )
        finally:
            if self._worker is not None:
                self._worker.close()
        return tuple(self._errors)

    def _on_loop(self) -> bool:
        try:
            return asyncio.get_running_loop() is self._loop
        except RuntimeError:
            return False

    def flush_pending(self) -> None:
        """Hands the pending events to reporters on the loop thread, outside recording locks."""
        while self._pending:
            queued = self._pending.popleft()
            if isinstance(queued, tuple):
                original, transform = queued
                event = transform(original)
            else:
                event = queued
            for delivery in self._deliveries:
                task = asyncio.create_task(self._deliver(delivery, delivery.tail, event))
                delivery.tail = task
                delivery.pending.add(task)
                task.add_done_callback(delivery.pending.discard)
                task.add_done_callback(retrieve_exception)

    async def _deliver(
        self, delivery: _Delivery, previous: asyncio.Task[None] | None, event: Event
    ) -> None:
        await self._await_callback(delivery, previous)
        if delivery.failed:
            return
        try:
            await self._invoke(delivery.reporter.on_event, detach(event))
        except (asyncio.CancelledError, KeyboardInterrupt, SystemExit):
            raise
        except BaseException as error:
            await self._fail(delivery, error)

    async def _close_bounded(self, delivery: _Delivery, timeout_ms: int) -> None:
        closing = asyncio.create_task(self._close(delivery))
        closing.add_done_callback(retrieve_exception)
        try:
            done, _ = await asyncio.wait({closing}, timeout=timeout_ms / 1000)
            if done:
                return
            if not delivery.failed:
                delivery.failed = True
                self._errors.append(
                    ErrorInfo(
                        name="TimeoutError",
                        message=f"reporter did not settle within {timeout_ms} ms",
                    )
                )
        except BaseException:
            await asyncio.gather(*self._abandon(delivery, closing), return_exceptions=True)
            raise
        await asyncio.gather(*self._abandon(delivery, closing), return_exceptions=True)

    def _abandon(
        self, delivery: _Delivery, closing: asyncio.Future[None]
    ) -> tuple[asyncio.Future[None], ...]:
        # The built-in reporter uses the event types defined in this module.
        from evalmany.core._reporters import _JsonlFile

        if self._worker is not None and isinstance(delivery.reporter, _JsonlFile):
            # Stop new I/O now; the worker owns cleanup after the issued I/O returns.
            self._worker.enqueue_cleanup(delivery.reporter._abandon(self._run_id))
        pending = (*delivery.pending, closing)
        for task in pending:
            _cancel_task(task)
        return pending

    async def _invoke(self, function: Callable[..., Any], *arguments: Any) -> None:
        if not inspect.iscoroutinefunction(function) and self._worker is None:
            self._worker = _DaemonWorker()
        await call_function(function, *arguments, _worker=self._worker)

    async def _await_callback(
        self, delivery: _Delivery, callback: asyncio.Task[None] | None
    ) -> None:
        """Observe callback cancellation without cancelling its successor."""
        if callback is None:
            return
        try:
            await callback
            if callback.cancelling():
                raise asyncio.CancelledError("reporter cancelled")
        except asyncio.CancelledError as error:
            waiter = asyncio.current_task()
            if waiter is not None and waiter.cancelling():
                raise
            await self._fail(delivery, error)

    async def _close(self, delivery: _Delivery) -> None:
        await self._await_callback(delivery, delivery.tail)
        try:
            close = getattr(delivery.reporter, "close", None)
            if close is not None:
                callback = asyncio.create_task(self._invoke(close))
                delivery.pending.add(callback)
                try:
                    await self._await_callback(delivery, callback)
                finally:
                    delivery.pending.discard(callback)
        except asyncio.CancelledError as error:
            task = asyncio.current_task()
            if task is not None and task.cancelling():
                raise
            await self._fail(delivery, error)
        except (KeyboardInterrupt, SystemExit):
            raise
        except BaseException as error:
            await self._fail(delivery, error)

    async def _fail(self, delivery: _Delivery, error: BaseException) -> None:
        """Record the first error, without formatting its traceback on the event loop."""
        if delivery.failed:
            return
        delivery.failed = True
        index = len(self._errors)
        # If the reporter times out during formatting, its first error is still reported.
        self._errors.append(ErrorInfo(name=type(error).__name__, message=error_message(error)))
        self._errors[index] = await call_in_thread(functools.partial(to_error_info, error))


def _now(origin: float | None = None) -> str:
    # `origin` is the same monotonic reading that the trial context uses for offsets.
    now_ns = perf_counter_ns() if origin is None else round(origin * 1_000_000_000)
    timestamp = (_TIME_ORIGIN_NS + now_ns) / 1_000_000_000
    return (
        datetime.fromtimestamp(timestamp, UTC)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )
