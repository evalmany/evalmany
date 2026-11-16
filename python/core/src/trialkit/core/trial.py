"""Runs one trial of a case: the program of the case, within the time limit of the trial."""

from __future__ import annotations

import asyncio
import functools
import inspect
import time
from collections.abc import Callable, Iterator, Sequence
from dataclasses import dataclass, replace
from typing import Any, Literal, Protocol

from trialkit.core.context import TrialContext
from trialkit.core.definitions import EvalCase, Scorer
from trialkit.core.errors import SkipSignal, error_class, misuse, to_error_info
from trialkit.core.events import EventBus
from trialkit.core.hashing import input_hash
from trialkit.core.results import ErrorInfo, Score, TokenUsage, TrialOutcome, TrialResult, UsageBy
from trialkit.core.score import parse_score
from trialkit.core.util import call_in_thread, error_message
from trialkit.core.validate import CheckedDefinition


@dataclass(frozen=True, slots=True)
class Skipped:
    """What `run_trial` returns when the task (or a scorer) called `ctx.skip`.

    `usage` is what the trial used before it skipped. It counts toward the run, but no trial
    result records it.
    """

    reason: str
    usage: TokenUsage
    usage_by: UsageBy | None = None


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
    stop: asyncio.Future[tuple[str, str]] | None = None,
    origin: float | None = None,
    retain_exception: bool = False,
) -> TrialResult | Skipped:
    """Runs the program of a case once, within the time limit of the trial.

    The program runs in its own asyncio task. A coroutine function of the user runs on the event
    loop, and a plain function runs in a worker thread, so that a blocking call does not stop the
    timer. A trial that takes longer than `timeout_ms` ends in `error`. Core gives its task one
    cancellation turn, then cancels it again and closes its coroutine instead of waiting for a task
    that ignores cancellation. When the asyncio task that awaits `run_trial` is cancelled, the
    asyncio task of the trial is cancelled too, and the cancellation propagates.
    """

    def attach(name: str, value: Any) -> None:
        bus.emit(
            {
                "type": "Attachment",
                "caseId": case_id,
                "trial": trial,
                "name": name,
                "value": value,
            }
        )

    started = time.perf_counter() if origin is None else origin
    ctx = TrialContext(case_id, trial, attach, origin=started)
    deadline = started + timeout_ms / 1000
    settled_at: float | None = None

    async def execute() -> Executed:
        __tracebackhide__ = True
        nonlocal settled_at
        try:
            return await program.execute(ctx)
        finally:
            # A sibling can delay the runner's next turn after this program already settled.
            settled_at = time.perf_counter()

    task: asyncio.Task[Executed] = asyncio.create_task(execute())
    task.add_done_callback(_retrieve)
    try:
        waiting: set[asyncio.Future[Any]] = {task}
        if stop is not None:
            waiting.add(stop)
        done, _ = await asyncio.wait(
            waiting, timeout=timeout_ms / 1000, return_when=asyncio.FIRST_COMPLETED
        )
        past_deadline = settled_at is not None and settled_at > deadline
    finally:
        # A task that ignores cancellation can still call `ctx` later: those calls do
        # nothing. Work that outlives the trial gets one cancellation turn, then core cancels
        # again and closes it.
        ctx._end()
        await _cancel_task(task)
    duration_ms = (time.perf_counter() - started) * 1000

    outcome: TrialOutcome = "error"
    scores: tuple[Score, ...] = ()
    error: ErrorInfo | None = None
    exception: BaseException | None = None
    if stop is not None and stop in done:
        name, message = stop.result()
        error = ErrorInfo(name=name, message=message)
    elif not done or past_deadline:
        error = ErrorInfo(name="TimeoutError", message=f"trial timed out after {timeout_ms} ms")
    elif task.cancelled():
        error = ErrorInfo(name="CancelledError", message="the task or a scorer was cancelled")
    else:
        failure = task.exception()
        if isinstance(failure, SkipSignal):
            return Skipped(failure.reason, ctx._usage.snapshot(), ctx._usage_by())
        if failure is not None:
            error = to_error_info(failure)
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
        usage_by=ctx._usage_by(),
        metrics=dict(ctx._metrics) if ctx._metrics else None,
        error=error,
        trace_id=ctx.trace_id,
        attachments=tuple(ctx._attachments),
        spans=ctx.spans,
        exception=exception if retain_exception else None,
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
        output = await call_function(task, *arguments)
    except (SkipSignal, asyncio.CancelledError, GeneratorExit):
        raise
    except BaseException:
        ctx._record_run(input)
        raise
    ctx._record_run(input, output)
    return output


async def call_function(function: Callable[..., Any], *arguments: Any) -> Any:
    """Calls a function of the user and gives back its result, awaited when it is awaitable.

    A coroutine function runs on the event loop. Any other function runs in a worker thread, so that
    a call that blocks (an SDK without async support, `time.sleep`) does not block the loop: the
    time limit of the trial, the other cases and `Ctrl+C` go on. The thread of a trial that timed
    out also goes on, in the background: Python cannot stop a thread, and the process does not wait
    for it when it exits. A function that returns an awaitable has its result awaited on the loop.
    """
    __tracebackhide__ = True
    if inspect.iscoroutinefunction(function):
        return await function(*arguments)
    result = await call_in_thread(functools.partial(function, *arguments))
    return await result if inspect.isawaitable(result) else result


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
    tasks = [asyncio.ensure_future(_score(scorer, case, output, scorer_ctx)) for scorer in scorers]
    for task in tasks:
        task.add_done_callback(_retrieve)
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_EXCEPTION)
        for task in tasks:
            if task.done():
                # A scorer that was cancelled has no error to return: `exception` raises
                # `CancelledError`, and the trial ends as a cancelled task.
                failure = task.exception()
                if failure is not None:
                    raise failure
        return tuple(task.result() for task in tasks)
    finally:
        # The model call of a sibling scorer stops, and its later `ctx` calls do nothing.
        for task in tasks:
            task.cancel()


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
        result = await call_function(scorer.score, case, output, ctx)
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


def _retrieve(task: asyncio.Future[Any]) -> None:
    """Marks the error of a task as read, so that an abandoned task logs nothing."""
    if not task.cancelled():
        task.exception()


async def _cancel_task(task: asyncio.Task[Any]) -> None:
    """Cancels a task without making shutdown wait for one that ignores cancellation."""
    if task.done():
        return
    task.cancel()
    # Give ordinary cancellation cleanup one loop turn. Do not wait for a task that catches the
    # cancellation and waits again: a second cancellation plus closing its coroutine bounds it.
    await asyncio.sleep(0)
    if task.done():
        return
    task.cancel()
    task.get_coro().close()
