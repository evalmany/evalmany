"""Runs one trial of a case: the program of the case, within the time limit of the trial."""

from __future__ import annotations

import asyncio
import functools
import threading
import time
from collections.abc import Callable, Iterator, Sequence
from dataclasses import dataclass
from typing import Any, Literal, Protocol, cast

from evalmany.core._context import RUN_ATTACHMENT, TrialContext
from evalmany.core._definitions import EvalCase, Scorer
from evalmany.core._errors import SkipSignal, error_class, is_misuse, to_error_info
from evalmany.core._events import Event, EventBus
from evalmany.core._hashing import input_hash
from evalmany.core._redaction import RunRedaction
from evalmany.core._results import (
    Attachment,
    ErrorInfo,
    Score,
    TokenUsage,
    TrialOutcome,
    TrialResult,
)
from evalmany.core._score import Scored, ThrownScore, execute_scorer, scorer_outcome
from evalmany.core._util import (
    _post,
    call_function,
    call_in_thread,
    error_message,
    require_real_timers,
    retrieve_exception,
)
from evalmany.core._validate import CheckedDefinition


@dataclass(frozen=True, slots=True)
class TrialEnd:
    """One trial's diagnostics and normalized contribution, even when both are not published."""

    result: TrialResult
    usage: TokenUsage | None
    skip: str | None
    settle_attachments: Callable[[str], Sequence[Attachment]] | None = None


@dataclass(frozen=True, slots=True)
class Executed:
    """What the program of a case gives back when a trial ran to its end.

    The trial passes when every score passed, unless `outcome` says it. The test form says it: a
    body that returned passes, also when a score that it caught did not pass. `failure` is the
    exception that made the body of a test fail (the test form), kept for a runner adapter that
    shows its traceback. The definition form has none.
    """

    scores: tuple[Score, ...]
    failure: BaseException | None = None
    outcome: Literal["pass", "fail"] | None = None


class CaseProgram(Protocol):
    """What a case runs in each trial, and what it knows about its input afterwards.

    The definition form runs the task and the scorers on the input of the case. The test form runs
    the body of the test.
    """

    async def execute(self, ctx: TrialContext) -> Executed:
        """Runs one trial. It raises what ended the trial in `error` (or `SkipSignal`)."""
        ...

    def input_hash(self) -> str | None:
        """The `inputHash` of the case, or `None` when its input is not known."""
        ...


class RunnerExit(Exception):
    """A runner requested an exit instead of a trial verdict."""

    def __init__(self, error: BaseException) -> None:
        super().__init__()
        self.error = error


_GuardCause = Literal["runTimeout", "maxErrors", "error"]


class _RunGuard:
    """One guard shared by the loop and the workers that check its deadline."""

    def __init__(self, *, started: float = 0, timeout_ms: int | None = None) -> None:
        self.lock = threading.RLock()
        loop = asyncio.get_running_loop()
        self.signal: asyncio.Future[None] = loop.create_future()
        self._loop_thread = threading.get_ident()
        self._timeout_ms = timeout_ms
        self.deadline = None if timeout_ms is None else started + timeout_ms / 1000
        self.cut: tuple[_GuardCause, ErrorInfo] | None = None
        self.closed = False
        self.unsettled: set[_TrialDeadline] = set()

    def halt(self, cause: _GuardCause, message: str) -> None:
        with self.lock:
            if self.cut is not None or self.closed:
                return
            name = "TimeoutError" if cause == "runTimeout" else "AbortError"
            error = ErrorInfo(name=name, message=message)
            self.cut = (cause, error)
            # A cut to active work counts before any of its waiters can resume or finish can run.
            for trial in self.unsettled:
                trial.cut_from_run(error)
            self.unsettled.clear()
            # Only the loop-owned notification waits for a loop turn.
            if threading.get_ident() == self._loop_thread:
                self.signal.set_result(None)
            else:
                _post(self.signal.get_loop(), self.signal.set_result, None)

    def expire(self, now: float, *, no_later_than: float = float("inf")) -> None:
        deadline = self.deadline
        if deadline is not None and deadline <= no_later_than and now > deadline:
            self.halt("runTimeout", f"run timed out after {self._timeout_ms} ms")

    def close(self) -> None:
        with self.lock:
            self.closed = True
            self.deadline = None


class _TrialDeadline:
    """Observes one trial's cutoff at dispatch, wake-up and settlement."""

    def __init__(
        self,
        clock: Callable[[], float],
        started: float,
        timeout_ms: int,
        guard: _RunGuard | None,
        on_stop: Callable[[], None] | None,
    ) -> None:
        self._clock = clock
        self._limit = started + timeout_ms / 1000
        self._timeout_ms = timeout_ms
        self._guard = guard
        self._on_stop = on_stop
        # Serialize a worker's trial cutoff with publication of the run guard.
        self._lock = guard.lock if guard is not None else threading.RLock()
        self._sealed_at: float | None = None
        self.cut: ErrorInfo | None = None
        if guard is not None:
            with self._lock:
                if guard.cut is None:
                    guard.unsettled.add(self)
                else:
                    self.cut_from_run(guard.cut[1])

    def cut_from_run(self, error: ErrorInfo) -> None:
        """Publish the run guard's cut while its lock is held."""
        self.cut = error
        if self._on_stop is not None:
            self._on_stop()

    def _observe(self, now: float, *, cancelling: bool = False) -> None:
        if self.cut is not None or self._sealed_at is not None or cancelling:
            return
        if self._guard is not None:
            self._guard.expire(now, no_later_than=self._limit)
        if self.cut is None and now > self._limit:
            self.cut = ErrorInfo(
                name="TimeoutError", message=f"trial timed out after {self._timeout_ms} ms"
            )
            if self._guard is not None:
                self._guard.unsettled.remove(self)

    def allows_dispatch(self) -> bool:
        with self._lock:
            if self._sealed_at is not None:
                return False
            self._observe(self._clock())
            return self.cut is None

    def wait_seconds(self) -> float | None:
        with self._lock:
            now = self._clock()
            self._observe(now)
            if self.cut is not None:
                return None
            limit = self._limit
            if self._guard is not None and self._guard.deadline is not None:
                limit = min(limit, self._guard.deadline)
            return max(limit - now, 0.001)

    def seal(self, *, cancelling: bool = False) -> float:
        with self._lock:
            if self._sealed_at is None:
                now = self._clock()
                self._observe(now, cancelling=cancelling)
                self._sealed_at = now
                if self.cut is None and self._guard is not None:
                    self._guard.unsettled.remove(self)
            return self._sealed_at


async def run_trial(  # noqa: PLR0913 - one keyword for each part of a trial
    *,
    case_id: str,
    program: CaseProgram,
    trial: int,
    timeout_ms: int,
    bus: EventBus,
    guard: _RunGuard | None = None,
    on_stop: Callable[[], None] | None = None,
    origin: float | None = None,
    retain_exception: bool = False,
    redact: RunRedaction | None = None,
    clock: Callable[[], float] | None = None,
) -> TrialEnd:
    """Runs the program of a case once, within the time limit of the trial.

    The program runs in its own asyncio task. A coroutine function of the user runs on the event
    loop, and a plain function runs in a worker thread, so that a blocking call does not stop the
    timer. A trial that takes longer than `timeout_ms` ends in `error`. Before returning, core
    waits up to 0.25 seconds after cancellation for cleanup, then cancels again and closes a
    still-pending coroutine. When the asyncio task that awaits `run_trial` is cancelled, the trial
    task is cancelled too, its cleanup is awaited, and the cancellation propagates.

    With redaction, only task-call attachments need to wait for the trial outcome.
    """

    clock = time.perf_counter if clock is None else clock
    now = clock
    started = clock() if origin is None else origin
    publication: (
        tuple[RunRedaction, list[Attachment], list[tuple[dict[str, Any], float, int]]] | None
    ) = None if redact is None else (redact, [], [])

    def attach(name: str, value: Any) -> None:
        if redact is None and not bus.has_reporters:
            return
        event = {
            "type": "AttachmentAdded",
            "caseId": case_id,
            "trial": trial,
            "name": name,
            "value": value,
        }
        if publication is not None:
            policy, shown, deferred = publication
            index = len(shown)
            shown.append(Attachment(name, value))
            if name == RUN_ATTACHMENT:
                deferred.append((event, now(), index))
                return

            def replace_attachment(queued: Event) -> Event:
                recorded = policy.record(queued)
                shown[index] = Attachment(name, recorded["value"])
                return cast("Event", recorded)

            bus.emit(event, transform=replace_attachment)
        else:
            bus.emit(event)

    def settle_attachments(outcome: str) -> Sequence[Attachment]:
        assert publication is not None
        policy, shown, deferred = publication
        for event, at, index in deferred:
            recorded = policy.record(event, outcome=outcome)
            shown[index] = Attachment(recorded["name"], recorded["value"])
            bus.emit(recorded, origin=at)
        return shown

    ctx = TrialContext(case_id, trial, attach, _origin=started)
    deadline = _TrialDeadline(clock, started, timeout_ms, guard, on_stop)
    ctx._dispatch_open = deadline.allows_dispatch

    async def execute() -> Executed:
        __tracebackhide__ = True
        try:
            require_real_timers()
            ctx._check_dispatch()
            return await program.execute(ctx)
        finally:
            # Record settlement before the coordinator resumes. Cleanup does not reopen it.
            deadline.seal()

    task: asyncio.Task[Executed] = asyncio.create_task(execute())
    task.add_done_callback(retrieve_exception)
    try:
        waiting: set[asyncio.Future[Any]] = {task} if guard is None else {task, guard.signal}
        while not task.done() and (seconds := deadline.wait_seconds()) is not None:
            await asyncio.wait(waiting, timeout=seconds, return_when=asyncio.FIRST_COMPLETED)
        ended = deadline.seal()
    except asyncio.CancelledError:
        # Preserve a guard that already cut pending work, before cleanup can publish a new one.
        deadline.seal(cancelling=True)
        raise
    finally:
        # Await cleanup before returning: loop shutdown must not cancel it again during its grace.
        # The cancellation helper force-closes a coroutine still pending after 0.25 seconds.
        ctx._end()
        ctx._cancel_work(task)
        await ctx._wait_for_cleanup()
    if publication is not None:
        bus.flush_pending()
    # A sibling's later loop turn or cleanup cannot extend work that already settled.
    duration_ms = (ended - started) * 1000

    outcome: TrialOutcome = "error"
    scores: tuple[Score, ...] = ()
    error = deadline.cut
    exception: BaseException | None = None
    skip = None
    if error is None:
        if task.cancelled():
            error = ErrorInfo(name="CancelledError", message="the task or a scorer was cancelled")
        else:
            failure = task.exception()
            if isinstance(failure, RunnerExit):
                raise failure
            if isinstance(failure, SkipSignal):
                skip = failure.reason
            elif failure is not None:
                error = await call_in_thread(functools.partial(to_error_info, failure))
                exception = failure
                # An infrastructure error or misuse ends the trial in error; other throws fail it.
                outcome = "error" if error_class(failure) == "error" else "fail"
            else:
                executed = task.result()
                scores = executed.scores
                exception = executed.failure
                passed = all(score.passed for score in scores)
                outcome = executed.outcome or ("pass" if passed else "fail")

    usage = ctx._usage.snapshot() if ctx._usage.recorded else None
    result = TrialResult(
        trial=trial,
        outcome=outcome,
        scores=scores,
        duration_ms=duration_ms,
        usage=usage if ctx._usage.visible() else None,
        usage_by=ctx._usage_by(),
        metrics=ctx._metrics or None,
        error=error,
        error_class=(
            ("misuse" if is_misuse(exception) else "infrastructure") if outcome == "error" else None
        ),
        trace_id=ctx.trace_id,
        attachments=tuple(ctx._attachments),
        spans=tuple(ctx._spans),
        exception=(
            ErrorInfo(
                type(exception).__name__, error.message if error else error_message(exception)
            )
            if retain_exception and exception is not None
            else None
        ),
        _original_exception=exception if retain_exception else None,
    )
    return TrialEnd(result, usage, skip, settle_attachments if redact is not None else None)


class DefinitionProgram:
    """What a case of the definition form runs: the task on the input of the case, then the scorers.

    The task call records the `run` attachment. The input of the case is known from the start.
    """

    def __init__(self, checked: CheckedDefinition, case: EvalCase[Any, Any]) -> None:
        self._checked = checked
        self._case = case
        # The task can change its input, so the hash is taken before the first trial.
        self._input_hash = input_hash(case.input)

    async def execute(self, ctx: TrialContext) -> Executed:
        __tracebackhide__ = True
        checked = self._checked
        value = _copy_input(self._case.input)
        arguments = (value, ctx) if checked.task_takes_context else (value,)
        output = await call_task(checked.task, arguments, ctx, value)
        case_view = functools.partial(checked.case_view, self._case, input=value)
        return Executed(await _score_all(checked.scorers, case_view, output, ctx))

    def input_hash(self) -> str | None:
        return self._input_hash


def _copy_input(value: Any) -> Any:
    """Copy exact dicts, lists and tuples iteratively, leaving every other object shared."""
    if type(value) not in (dict, list, tuple):
        return value
    # Each frame holds its type, keys, remaining members, copied members and source identity.
    frames: list[tuple[type, list[Any], Iterator[Any], list[Any], int | None]] = [
        (list, [], iter((value,)), [], None)
    ]
    completed: dict[int, Any] = {}
    active: set[int] = set()
    while True:
        kind, keys, members, copied, identity = frames[-1]
        for member in members:
            member_type = type(member)
            if member_type not in (dict, list, tuple):
                copied.append(member)
                continue
            member_id = id(member)
            if member_id in completed:
                copied.append(completed[member_id])
                continue
            if member_id in active:
                raise TypeError("case input contains a cycle")
            active.add(member_id)
            if member_type is dict:
                names = list(member)
                frames.append((dict, names, iter(member.values()), [], member_id))
            else:
                frames.append((member_type, [], iter(member), [], member_id))
            break
        else:
            frames.pop()
            built = dict(zip(keys, copied, strict=True)) if kind is dict else kind(copied)
            if identity is not None:
                active.remove(identity)
                completed[identity] = built
            if not frames:
                return built[0]
            frames[-1][3].append(built)


async def call_task(
    task: Callable[..., Any],
    arguments: Sequence[Any],
    ctx: TrialContext,
    input: Any,
    refuse: Callable[[BaseException], None] | None = None,
) -> Any:
    """Calls the task, and records the `run` attachment when the call settles in its trial.

    The attachment has the input, and the output when the task returned. A task that called
    `ctx.skip` records nothing, and neither does a call that did not settle before its trial ended
    (a timeout, a cancelled run): `ctx` does nothing after the end. When core refuses to record
    the call (an input that is not JSON, an output that it cannot read), the call raises that
    `misuse` error, and `refuse` gets it first.
    """
    __tracebackhide__ = True
    try:
        output = await call_function(task, *arguments, _before=ctx._check_dispatch)
    except (SkipSignal, asyncio.CancelledError, GeneratorExit):
        raise
    except BaseException:
        ctx._record_run(input)
        raise
    try:
        ctx._record_run(input, output)
    except Exception as error:
        if refuse is not None:
            refuse(error)
        raise
    return output


async def _score_all(
    scorers: Sequence[Scorer[Any, Any, Any]],
    case_view: Callable[[], EvalCase[Any, Any]],
    output: Any,
    ctx: TrialContext,
) -> tuple[Score, ...]:
    """Runs every scorer at the same time. When one of them raises an error that ends the trial,
    the trial ends at once. A scorer that raises any other error has a failing score, and the
    other scorers go on to their end."""
    __tracebackhide__ = True
    scorer_ctx = ctx._scorer_context()
    tasks = [
        asyncio.create_task(execute_scorer(scorer, case_view(), output, scorer_ctx))
        for scorer in scorers
    ]
    settled: list[asyncio.Future[Score]] = []
    for task in tasks:
        completion: asyncio.Future[Score] = task.get_loop().create_future()
        task.add_done_callback(functools.partial(_publish_scorer_outcome, completion))
        settled.append(completion)
    joined = asyncio.gather(*settled)
    joined.add_done_callback(retrieve_exception)
    try:
        # The context owns cancellation and its cleanup grace, not the gather's waiter.
        return tuple(await asyncio.shield(joined))
    finally:
        # The model call of a sibling scorer stops, and its later `ctx` calls do nothing.
        for task in tasks:
            ctx._cancel_work(task)


def _publish_scorer_outcome(completion: asyncio.Future[Score], task: asyncio.Task[Scored]) -> None:
    """Join the scorer's actual verdict, not a return value left by a cancelled task."""
    outcome = scorer_outcome(task)
    if isinstance(outcome, BaseException):
        completion.set_exception(outcome)
    else:
        completion.set_result(outcome.score if isinstance(outcome, ThrownScore) else outcome)
