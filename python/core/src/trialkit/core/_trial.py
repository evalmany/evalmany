"""Runs one trial of a case: the program of the case, within the time limit of the trial."""

from __future__ import annotations

import asyncio
import functools
import time
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Any, Literal, Protocol

from trialkit.core._context import TrialContext
from trialkit.core._definitions import EvalCase, Scorer
from trialkit.core._errors import SkipSignal, error_class, is_misuse, misuse, to_error_info
from trialkit.core._events import EventBus
from trialkit.core._hashing import input_hash
from trialkit.core._results import (
    Attachment,
    ErrorInfo,
    Score,
    TokenUsage,
    TrialOutcome,
    TrialResult,
    UsageBy,
)
from trialkit.core._score import parse_score, scorer_outcome
from trialkit.core._spans import Span
from trialkit.core._util import (
    call_function,
    call_in_thread,
    error_message,
    require_real_timers,
    retrieve_exception,
)
from trialkit.core._validate import CheckedDefinition


@dataclass(frozen=True, slots=True)
class Skipped:
    """What `run_trial` returns when the task (or a scorer) called `ctx.skip`.

    `usage` is what the trial used before it skipped. It counts toward the run, but no trial
    result records it.
    """

    reason: str
    usage: TokenUsage | None
    usage_by: UsageBy | None = None
    attachments: tuple[Attachment, ...] = ()
    metrics: Mapping[str, float] | None = None
    trace_id: str | None = None
    spans: tuple[Span, ...] = ()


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


async def run_trial(  # noqa: PLR0913 - one keyword for each part of a trial
    *,
    case_id: str,
    program: CaseProgram,
    trial: int,
    timeout_ms: int,
    bus: EventBus,
    stop: asyncio.Future[tuple[str, str, float]] | None = None,
    on_stop: Callable[[], None] | None = None,
    origin: float | None = None,
    retain_exception: bool = False,
    run_deadline: float | None = None,
    expire_run: Callable[[], None] | None = None,
) -> TrialResult | Skipped:
    """Runs the program of a case once, within the time limit of the trial.

    The program runs in its own asyncio task. A coroutine function of the user runs on the event
    loop, and a plain function runs in a worker thread, so that a blocking call does not stop the
    timer. A trial that takes longer than `timeout_ms` ends in `error`. Before returning, core
    waits up to 0.25 seconds after cancellation for cleanup, then cancels again and closes a
    still-pending coroutine. When the asyncio task that awaits `run_trial` is cancelled, the trial
    task is cancelled too, its cleanup is awaited, and the cancellation propagates.
    """

    def attach(name: str, value: Any) -> None:
        if not bus.has_reporters:
            return
        bus.emit(
            {
                "type": "AttachmentAdded",
                "caseId": case_id,
                "trial": trial,
                "name": name,
                "value": value,
            }
        )

    require_real_timers()
    started = time.perf_counter() if origin is None else origin
    ctx = TrialContext(case_id, trial, attach, _origin=started)
    deadline = started + timeout_ms / 1000
    ctx._deadline = deadline if run_deadline is None else min(deadline, run_deadline)
    ctx._stop = stop
    ctx._dispatch_clock = time.perf_counter
    settled_at: float | None = None

    async def execute() -> Executed:
        __tracebackhide__ = True
        nonlocal settled_at
        try:
            if expire_run is not None:
                expire_run()
            ctx._check_dispatch()
            return await program.execute(ctx)
        finally:
            # A sibling can delay the runner's next turn after this program already settled.
            settled_at = time.perf_counter()
            if expire_run is not None:
                expire_run()

    task: asyncio.Task[Executed] = asyncio.create_task(execute())
    task.add_done_callback(retrieve_exception)
    try:
        waiting: set[asyncio.Future[Any]] = {task}
        if stop is not None:
            waiting.add(stop)
        done, _ = await asyncio.wait(
            waiting, timeout=timeout_ms / 1000, return_when=asyncio.FIRST_COMPLETED
        )
        past_deadline = settled_at is not None and settled_at > deadline
    finally:
        # Await cleanup before returning: loop shutdown must not cancel it again during its grace.
        # The cancellation helper force-closes a coroutine still pending after 0.25 seconds.
        ctx._end()
        ctx._cancel_work(task)
        await ctx._wait_for_cleanup()
    # A sibling's later loop turn or cleanup cannot extend work that already settled.
    ended = time.perf_counter() if settled_at is None else settled_at
    duration_ms = (ended - started) * 1000

    outcome: TrialOutcome = "error"
    scores: tuple[Score, ...] = ()
    error: ErrorInfo | None = None
    exception: BaseException | None = None
    guard = stop.result() if stop is not None and stop in done else None
    if guard is not None and (settled_at is None or settled_at > guard[2] or past_deadline):
        if on_stop is not None:
            on_stop()
        error = ErrorInfo(name=guard[0], message=guard[1])
    elif not done or past_deadline:
        error = ErrorInfo(name="TimeoutError", message=f"trial timed out after {timeout_ms} ms")
    elif task.cancelled():
        error = ErrorInfo(name="CancelledError", message="the task or a scorer was cancelled")
    else:
        failure = task.exception()
        if isinstance(failure, SkipSignal):
            return Skipped(
                reason=failure.reason,
                usage=ctx._usage.snapshot() if ctx._usage.recorded else None,
                usage_by=ctx._usage_by(),
                attachments=tuple(ctx._attachments),
                metrics=ctx._metrics or None,
                trace_id=ctx.trace_id,
                spans=tuple(ctx._spans),
            )
        if failure is not None:
            error = await call_in_thread(functools.partial(to_error_info, failure))
            exception = failure
            # An infrastructure error ends the trial in `error`, and so does a mistake in the use
            # of trialkit. Any other error is what the task has to say: the trial fails, and the
            # error stays on the trial as its reason.
            outcome = "error" if error_class(failure) == "error" else "fail"
        else:
            executed = task.result()
            scores = executed.scores
            exception = executed.failure
            passed = all(score.passed for score in scores)
            outcome = executed.outcome or ("pass" if passed else "fail")

    return TrialResult(
        trial=trial,
        outcome=outcome,
        scores=scores,
        duration_ms=duration_ms,
        usage=ctx._usage.snapshot() if ctx._usage.visible() else None,
        _usage_recorded=ctx._usage.recorded,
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
        definition = self._checked.definition
        case = replace(self._case, input=_copy_input(self._case.input))
        arguments = (case.input, ctx) if self._checked.task_takes_context else (case.input,)
        output = await call_task(definition.task, arguments, ctx, case.input)
        return Executed(await _score_all(definition.scorers, case, output, ctx))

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
    task: Callable[..., Any], arguments: Sequence[Any], ctx: TrialContext, input: Any
) -> Any:
    """Calls the task, and records the `run` attachment when the call settles in its trial.

    The attachment has the input, and the output when the task returned. A task that called
    `ctx.skip` records nothing, and neither does a call that did not settle before its trial ended
    (a timeout, a cancelled run): `ctx` does nothing after the end.
    """
    __tracebackhide__ = True
    try:
        output = await call_function(task, *arguments, _before=ctx._check_dispatch)
    except (SkipSignal, asyncio.CancelledError, GeneratorExit):
        raise
    except BaseException:
        ctx._record_run(input)
        raise
    ctx._record_run(input, output)
    return output


async def _score_all(
    scorers: Sequence[Scorer[Any, Any, Any]],
    case: EvalCase[Any, Any],
    output: Any,
    ctx: TrialContext,
) -> tuple[Score, ...]:
    """Runs every scorer at the same time. When one of them raises an error that ends the trial,
    the trial ends at once. A scorer that raises any other error has a failing score, and the
    other scorers go on to their end."""
    __tracebackhide__ = True
    scorer_ctx = ctx._scorer_context()
    tasks = [asyncio.create_task(_score(scorer, case, output, scorer_ctx)) for scorer in scorers]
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


def _publish_scorer_outcome(completion: asyncio.Future[Score], task: asyncio.Task[Score]) -> None:
    """Join the scorer's actual verdict, not a return value left by a cancelled task."""
    outcome = scorer_outcome(task)
    if isinstance(outcome, BaseException):
        completion.set_exception(outcome)
    else:
        completion.set_result(outcome)


async def _score(
    scorer: Scorer[Any, Any, Any], case: EvalCase[Any, Any], output: Any, ctx: TrialContext
) -> Score:
    """Validates the result of a scorer and records it under the name and version of the scorer.

    A scorer that raises an error that is no infrastructure problem has a failing score, and the
    message of the error is its reason. A result that is not valid, and an infrastructure error,
    end the trial in `error`.
    """
    __tracebackhide__ = True
    try:
        result = await call_function(scorer.score, case, output, ctx, _before=ctx._check_dispatch)
    except (SkipSignal, asyncio.CancelledError, KeyboardInterrupt, SystemExit):
        raise
    except BaseException as error:
        if error_class(error) == "error":
            raise
        return Score(
            name=scorer.name,
            version=scorer.version,
            value=0.0,
            passed=False,
            reason=error_message(error),
        )
    parsed = parse_score(result, "unit")
    if isinstance(parsed, str):
        raise misuse(TypeError(f'scorer "{scorer.name}" returned {parsed}'))
    return Score(
        name=scorer.name,
        version=scorer.version,
        value=parsed.value,
        passed=parsed.passed,
        reason=parsed.reason,
        data=parsed.data,
    )
