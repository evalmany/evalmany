"""Runs the subject once for a case and scores its output."""

from __future__ import annotations

import asyncio
import inspect
import time
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from trialkit.core.context import TrialContext
from trialkit.core.definitions import EvalCase, EvalDefinition, Scorer
from trialkit.core.errors import SkipSignal, to_error_info
from trialkit.core.events import EventBus
from trialkit.core.results import ErrorInfo, Score, TokenUsage, TrialOutcome, TrialResult
from trialkit.core.score import parse_score


@dataclass(frozen=True, slots=True)
class Skipped:
    """What `run_trial` returns when the subject (or a scorer) called `ctx.skip`.

    `usage` is what the trial used before it skipped. It counts toward the run, but no trial
    result records it.
    """

    reason: str
    usage: TokenUsage


async def run_trial(
    *,
    definition: EvalDefinition[Any, Any, Any],
    case: EvalCase[Any, Any],
    attempt: int,
    timeout_ms: int,
    bus: EventBus,
) -> TrialResult | Skipped:
    """Runs the subject once, then the scorers, within the time limit of the trial.

    The subject and the scorers run in their own task. A trial that takes longer than `timeout_ms`
    ends in `error`, even when the subject ignores the cancellation of its task: nobody waits for
    it. When the task that awaits `run_trial` is cancelled, the task of the subject is cancelled
    too, and the cancellation propagates.
    """

    def attach(name: str, value: Any) -> None:
        bus.emit(
            {
                "type": "Attachment",
                "caseId": case.id,
                "attempt": attempt,
                "name": name,
                "value": value,
            }
        )

    ctx = TrialContext(case.id, attempt, attach)
    started = time.perf_counter()
    task: asyncio.Future[tuple[Score, ...]] = asyncio.ensure_future(_execute(definition, case, ctx))
    task.add_done_callback(_retrieve)
    try:
        done, _ = await asyncio.wait({task}, timeout=timeout_ms / 1000)
    finally:
        # A subject that ignores the cancellation can still call `ctx` later: those calls do
        # nothing. Work that outlives the trial stops with it.
        ctx._end()
        task.cancel()
    duration_ms = (time.perf_counter() - started) * 1000

    outcome: TrialOutcome = "error"
    scores: tuple[Score, ...] = ()
    error: ErrorInfo | None = None
    if not done:
        error = ErrorInfo(name="TimeoutError", message=f"trial timed out after {timeout_ms} ms")
    elif task.cancelled():
        error = ErrorInfo(name="CancelledError", message="the subject or a scorer was cancelled")
    else:
        failure = task.exception()
        if isinstance(failure, SkipSignal):
            return Skipped(failure.reason, TokenUsage(ctx._input_tokens, ctx._output_tokens))
        if failure is not None:
            error = to_error_info(failure)
        else:
            scores = task.result()
            outcome = "pass" if all(score.passed for score in scores) else "fail"

    has_usage = ctx._input_tokens > 0 or ctx._output_tokens > 0
    return TrialResult(
        attempt=attempt,
        outcome=outcome,
        scores=scores,
        duration_ms=duration_ms,
        usage=TokenUsage(ctx._input_tokens, ctx._output_tokens) if has_usage else None,
        metrics=dict(ctx._metrics) if ctx._metrics else None,
        error=error,
        trace_id=ctx.trace_id,
        attachments=tuple(ctx._attachments),
    )


async def _execute(
    definition: EvalDefinition[Any, Any, Any], case: EvalCase[Any, Any], ctx: TrialContext
) -> tuple[Score, ...]:
    output = definition.subject(case.input, ctx)
    if inspect.isawaitable(output):
        output = await output
    return await _score_all(definition.scorers, case, output, ctx)


async def _score_all(
    scorers: Sequence[Scorer[Any, Any, Any]],
    case: EvalCase[Any, Any],
    output: Any,
    ctx: TrialContext,
) -> tuple[Score, ...]:
    """Runs every scorer at the same time. When one of them raises, the trial ends at once."""
    tasks = [asyncio.ensure_future(_score(scorer, case, output, ctx)) for scorer in scorers]
    for task in tasks:
        task.add_done_callback(_retrieve)
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_EXCEPTION)
        for task in tasks:
            if task.done():
                if task.cancelled():
                    raise asyncio.CancelledError("a scorer was cancelled")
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
    """Validates the result of a scorer and records it under the name and version of the scorer."""
    result = scorer.score(case, output, ctx)
    if inspect.isawaitable(result):
        result = await result
    parsed = parse_score(result, "unit")
    if isinstance(parsed, str):
        raise TypeError(f'scorer "{scorer.name}" returned {parsed}')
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
