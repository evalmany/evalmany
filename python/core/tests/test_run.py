"""Tests of `run_eval` and `start_run`. They mirror `packages/core/test/run.test.ts`."""

from __future__ import annotations

import asyncio
import contextlib
import gc
import itertools
import math
import re
import threading
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, replace
from datetime import datetime
from types import MappingProxyType, SimpleNamespace
from typing import Any, cast

import pytest

from python.core.tests.support import (
    MemoryReporter,
    assert_frames_of_core_are_hidden,
    asynctest,
    equals,
    loop_problems,
    named_scorer,
    nested,
    scripted_eval,
    single_case_eval,
)
from trialkit.core import (
    AtLeast,
    Attachment,
    CaseResult,
    Dataset,
    EvalCase,
    EvalDefinition,
    Event,
    InfrastructureError,
    ScoreValue,
    TokenUsage,
    TrialContext,
    rate,
    run_eval,
)
from trialkit.core import _run as run_module
from trialkit.core._hashing import config_hash, input_hash
from trialkit.core._version import VERSION
from trialkit.core.adapter import create_suite, start_run
from trialkit.core.util import canonical_json, sha256_hex

RIGHT = "right"
ONE_CASE = [EvalCase(id="a", input="in", expected=RIGHT)]
# Scheduling allowance for an event that must happen. A test that passes never waits this long.
LOOP_LIMIT_S = 120


async def never(_: str, ctx: TrialContext) -> str:
    """A task that waits for ever, as a call to a model that does not answer."""
    await asyncio.Event().wait()
    return RIGHT


def filter_that_raises_for(case_id: str) -> Callable[[EvalCase[Any, Any]], bool]:
    """A filter that accepts every case, except `case_id`: it raises for that one."""

    def bad_filter(case: EvalCase[Any, Any]) -> bool:
        if case.id == case_id:
            raise RuntimeError("bad filter")
        return True

    return bad_filter


class TestOutcomes:
    @asynctest
    async def test_reports_pass_fail_and_error_and_the_summary(self) -> None:
        definition, _ = scripted_eval({"good": ["pass"], "bad": ["fail"], "broken": ["error"]})
        result = await run_eval(definition)
        assert [(c.case_id, c.outcome) for c in result.cases] == [
            ("good", "pass"),
            ("bad", "fail"),
            ("broken", "error"),
        ]
        assert result.cases[1].reason == (
            "0 of 1 trials passed, needs 1; equals: expected right, got wrong"
        )
        assert result.cases[2].reason == "ScriptedError: scripted error in broken trial 1"
        assert result.summary.cases == {
            "pass": 1,
            "fail": 1,
            "error": 1,
            "skip": 0,
            "xfail": 0,
            "xpass": 0,
        }
        assert result.summary.ok is False

    @asynctest
    async def test_maps_marked_cases_to_xfail_and_xpass(self) -> None:
        definition, _ = scripted_eval({"known": ["fail"], "fixed": ["pass"]})
        cases = [replace(c, xfail="bug 42") for c in definition.dataset.cases]
        result = await run_eval(replace(definition, dataset=Dataset(id="x", cases=cases)))
        assert [c.outcome for c in result.cases] == ["xfail", "xpass"]
        assert result.cases[0].reason == "bug 42"
        assert result.cases[1].reason is not None
        assert "remove the mark" in result.cases[1].reason
        assert result.summary.ok is True

    @asynctest
    async def test_skips_marked_and_filtered_cases_without_calling_the_task(self) -> None:
        definition, calls = scripted_eval({"a": ["pass"], "b": ["pass"], "c": ["pass"]})
        cases = [
            replace(c, skip="setup missing") if c.id == "a" else c for c in definition.dataset.cases
        ]
        result = await run_eval(
            replace(definition, dataset=Dataset(id="x", cases=cases)),
            filter=lambda case: case.id != "b",
        )
        assert [(c.outcome, c.reason) for c in result.cases] == [
            ("skip", "setup missing"),
            ("skip", "filtered out"),
            ("pass", None),
        ]
        assert list(calls) == ["c"]

    @asynctest
    async def test_skips_the_case_when_the_task_calls_ctx_skip(self) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.skip("login failed")

        result = await run_eval(single_case_eval(task))
        assert (result.cases[0].outcome, result.cases[0].reason) == ("skip", "login failed")

    @asynctest
    async def test_a_task_that_catches_exception_does_not_swallow_ctx_skip(self) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            try:
                ctx.skip("setup failed")
            except Exception:
                return RIGHT

        result = await run_eval(single_case_eval(task))
        assert result.cases[0].outcome == "skip"

    @asynctest
    async def test_accepts_a_task_that_returns_its_output_without_awaiting(self) -> None:
        def task(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(single_case_eval(task))
        assert result.cases[0].outcome == "pass"

    @asynctest
    async def test_accepts_a_scorer_that_is_a_coroutine_function(self) -> None:
        class Slow:
            name = "slow"
            version = "1"

            async def score(
                self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext
            ) -> ScoreValue:
                await asyncio.sleep(0)
                return ScoreValue(1.0, passed=True)

        async def task(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(single_case_eval(task, scorers=[Slow()]))
        assert result.cases[0].outcome == "pass"

    @asynctest
    async def test_records_attachments_usage_metrics_and_the_trace_id_on_the_trial(self) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.attach("request", {"prompt": "p"})
            ctx.add_usage(input_tokens=10, output_tokens=2)
            ctx.add_usage(input_tokens=5)
            ctx.metric("latencyMs", 12.5)
            ctx.metric("latencyMs", 13)
            ctx.trace_id = "trace-1"
            return RIGHT

        trial = (await run_eval(single_case_eval(task))).cases[0].trials[0]
        # The task call records its own attachment after the ones of the task.
        assert trial.attachments == (
            Attachment("request", {"prompt": "p"}),
            Attachment("run", {"input": "in", "output": RIGHT}),
        )
        assert trial.usage == TokenUsage(15, 2)
        assert trial.metrics == {"latencyMs": 13}
        assert trial.trace_id == "trace-1"

    @asynctest
    async def test_gives_the_trial_number_and_the_case_id_to_the_task(self) -> None:
        seen: list[tuple[str, int]] = []

        async def task(_: str, ctx: TrialContext) -> str:
            seen.append((ctx.case_id, ctx.trial))
            return "wrong"

        await run_eval(single_case_eval(task, trials=2, early_stop=False))
        assert seen == [("only", 1), ("only", 2)]

    @pytest.mark.parametrize(
        ("counts", "expected"),
        [
            ((10, 2), (10, 2)),
            # ECMAScript `Math.round` rounds half up. Python's `round` goes to the even number.
            ((2.5, 0.5), (3, 1)),
            ((1.5, 3.4), (2, 3)),
            ((0.49999999999999994, 0), (0, 0)),
        ],
    )
    @asynctest
    async def test_rounds_token_counts_as_typescript_does(
        self, counts: tuple[float, float], expected: tuple[int, int]
    ) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.add_usage(input_tokens=counts[0], output_tokens=counts[1])
            ctx.add_usage(input_tokens=1)
            return RIGHT

        result = await run_eval(single_case_eval(task))
        usage = result.summary.usage
        assert (usage.input_tokens, usage.output_tokens) == (expected[0] + 1, expected[1])

    @pytest.mark.parametrize(
        ("input_tokens", "output_tokens"), [(-1, 0), (0, -0.5), (math.nan, 0), (0, math.inf)]
    )
    @asynctest
    async def test_negative_or_non_finite_token_usage_is_a_task_bug(
        self, input_tokens: float, output_tokens: float
    ) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.add_usage(input_tokens=input_tokens, output_tokens=output_tokens)
            return RIGHT

        result = await run_eval(single_case_eval(task))
        assert result.cases[0].outcome == "error"
        assert "add_usage: token counts must be finite and >= 0" in (result.cases[0].reason or "")

    @asynctest
    async def test_a_metric_that_is_not_finite_is_a_task_bug(self) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.metric("latency", math.nan)
            return RIGHT

        result = await run_eval(single_case_eval(task))
        assert 'metric "latency": NaN is not a finite number' in (result.cases[0].reason or "")


class TestInvalidScores:
    @staticmethod
    async def run_with(result: object) -> tuple[str, str | None]:
        class Scoring:
            name = "scoring"
            version = "1"

            def score(self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> Any:
                return result

        async def task(_: str, ctx: TrialContext) -> str:
            return RIGHT

        run = await run_eval(
            single_case_eval(task, scorers=[Scoring()]), reporters=[MemoryReporter()]
        )
        assert run.reporter_errors == ()
        return run.cases[0].outcome, run.cases[0].reason

    @pytest.mark.parametrize(
        ("result", "problem"),
        [
            (ScoreValue(2.0, passed=True), "value 2; it must be from 0 to 1"),
            (ScoreValue(-0.1, passed=True), "value -0.1; it must be from 0 to 1"),
            (ScoreValue(math.nan, passed=True), "value NaN; it must be from 0 to 1"),
            (ScoreValue(value=True, passed=True), "value true; it must be from 0 to 1"),
            (ScoreValue("1", passed=True), 'value "1"; it must be from 0 to 1'),  # type: ignore[arg-type]
            (ScoreValue(1.0, "yes"), 'passed "yes"; it must be a boolean'),  # type: ignore[arg-type]
            (ScoreValue(1.0, 1), "passed 1; it must be a boolean"),  # type: ignore[arg-type]
            (ScoreValue(1.0, passed=True, reason=42), "reason 42; it must be a string"),  # type: ignore[arg-type]
            (None, "null; it must be a ScoreValue"),
            ({"value": 1, "passed": True}, "it must be a ScoreValue"),
        ],
    )
    @asynctest
    async def test_an_invalid_score_is_an_error_not_a_fail(
        self, result: object, problem: str
    ) -> None:
        outcome, reason = await self.run_with(result)
        assert outcome == "error"
        assert reason is not None
        assert reason.startswith('TypeError: scorer "scoring" returned ')
        assert problem in reason

    @asynctest
    async def test_a_score_keeps_only_its_known_fields_under_the_scorer_name(self) -> None:
        class Wordy:
            name = "real"
            version = "2"

            def score(self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
                return ScoreValue(1, passed=True, reason="why", data={"k": 1})

        async def task(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(single_case_eval(task, scorers=[Wordy()]))
        (score,) = result.cases[0].trials[0].scores
        assert (score.name, score.version, score.value, score.passed) == ("real", "2", 1, True)
        assert (score.reason, score.data) == ("why", {"k": 1})


class TestTimeouts:
    @asynctest
    async def test_ends_a_slow_trial_in_error_even_if_the_task_ignores_the_cancellation(
        self,
    ) -> None:
        # A real 20 ms wait: the trial limit is a timer, and this test is about it firing.
        released = asyncio.Event()

        async def stubborn(_: str, ctx: TrialContext) -> str:
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                await released.wait()  # Ignores the cancellation, and takes its time.
            return RIGHT

        run = asyncio.ensure_future(run_eval(single_case_eval(stubborn), trial_timeout_ms=20))
        result = await run
        released.set()
        assert (result.cases[0].outcome, result.cases[0].reason) == (
            "error",
            "TimeoutError: trial timed out after 20 ms",
        )

    @asynctest
    async def test_asyncio_run_does_not_wait_for_a_task_that_ignores_cancellation(
        self,
    ) -> None:
        loop = asyncio.get_running_loop()
        completed = asyncio.Event()
        failures: list[BaseException] = []
        outcomes: list[tuple[str, str | None]] = []

        async def stubborn(_: str, ctx: TrialContext) -> str:
            while True:
                try:
                    await asyncio.Event().wait()
                except asyncio.CancelledError:
                    continue

        def execute() -> None:
            try:
                result = asyncio.run(run_eval(single_case_eval(stubborn), trial_timeout_ms=200))
                case = result.cases[0]
                outcomes.append((case.outcome, case.reason))
            except BaseException as error:
                failures.append(error)
            finally:
                loop.call_soon_threadsafe(completed.set)

        thread = threading.Thread(target=execute, daemon=True)
        thread.start()
        # This wait_for is a regression watchdog, not a duration assertion: the 200 ms trial
        # timeout is the behavior this test checks. Without it, a broken shutdown would hang.
        await asyncio.wait_for(completed.wait(), timeout=LOOP_LIMIT_S)
        assert failures == []
        assert outcomes == [("error", "TimeoutError: trial timed out after 200 ms")]

    @asynctest
    async def test_ends_in_error_when_a_coroutine_blocks_the_event_loop(self) -> None:
        async def blocks(_: str, ctx: TrialContext) -> str:
            time.sleep(0.2)
            return RIGHT

        # A real blocking call is required to starve the loop. The assertion checks the observable
        # outcome, not how long the call took.
        result = await run_eval(single_case_eval(blocks), trial_timeout_ms=20)

        assert (result.cases[0].outcome, result.cases[0].reason) == (
            "error",
            "TimeoutError: trial timed out after 20 ms",
        )

    @asynctest
    async def test_cancels_the_asyncio_task_of_the_trial_when_the_trial_times_out(self) -> None:
        cancelled = asyncio.Event()

        async def task(_: str, ctx: TrialContext) -> str:
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()
            return RIGHT

        # A real 20 ms wait, as above. 120 s only waits for the task to record the cancellation.
        await run_eval(single_case_eval(task), trial_timeout_ms=20)
        await asyncio.wait_for(cancelled.wait(), timeout=LOOP_LIMIT_S)

    @asynctest
    async def test_drops_what_a_timed_out_task_records_after_its_trial_ended(self) -> None:
        reporter = MemoryReporter()
        late = asyncio.Event()

        async def task(_: str, ctx: TrialContext) -> str:
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.Event().wait()  # A task that ignores the cancellation goes on.
            ctx.attach("late", "response")
            ctx.add_usage(input_tokens=5)
            ctx.metric("late", 1)
            ctx.trace_id = "late-trace"
            late.set()
            return RIGHT

        # A real 10 ms wait: the trial must time out before the task records anything.
        result = await run_eval(single_case_eval(task), trial_timeout_ms=10, reporters=[reporter])
        await late.wait()
        assert reporter.events[-1]["type"] == "RunCompleted"
        assert "AttachmentAdded" not in reporter.types()
        trial = result.cases[0].trials[0]
        assert trial.outcome == "error"
        assert (trial.attachments, trial.usage, trial.metrics) == ((), None, None)

    @asynctest
    async def test_keeps_what_the_trial_recorded_before_its_end_and_drops_what_comes_after(
        self,
    ) -> None:
        reporter = MemoryReporter()
        late = asyncio.Event()
        late_errors: list[Exception] = []

        async def task(_: str, ctx: TrialContext) -> str:
            ctx.add_usage(input_tokens=3, output_tokens=4)
            ctx.metric("steps", 1)
            ctx.attach("early", "kept")
            ctx.trace_id = "early-trace"
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.Event().wait()  # A task that ignores the cancellation goes on.
            # The trial ended before the cancellation. A late call does nothing, also a call with
            # a wrong argument: it must not raise into a task that nobody waits for.
            late_calls: list[Callable[[], object]] = [
                lambda: ctx.add_usage(input_tokens=50, output_tokens=60),
                lambda: ctx.add_usage(input_tokens=-1),
                lambda: ctx.metric("steps", 2),
                lambda: ctx.metric("more", math.nan),
                lambda: ctx.attach("late", "dropped"),
                lambda: ctx.attach("bad", object()),
                lambda: setattr(ctx, "trace_id", "late-trace"),
            ]
            for call in late_calls:
                try:
                    call()
                except Exception as error:
                    late_errors.append(error)
            late.set()
            return RIGHT

        # A real 10 ms wait: the trial must time out before the task goes on.
        result = await run_eval(single_case_eval(task), trial_timeout_ms=10, reporters=[reporter])
        await asyncio.wait_for(late.wait(), timeout=LOOP_LIMIT_S)

        trial = result.cases[0].trials[0]
        assert trial.outcome == "error"
        assert trial.usage == TokenUsage(3, 4)
        assert trial.metrics == {"steps": 1}
        assert [attachment.name for attachment in trial.attachments] == ["early"]
        assert trial.trace_id == "early-trace"
        assert result.summary.usage == TokenUsage(3, 4)
        written = next(e for e in reporter.events if e["type"] == "TrialCompleted")
        assert (written["usage"], written["metrics"], written["traceId"]) == (
            {"inputTokens": 3, "outputTokens": 4},
            {"steps": 1},
            "early-trace",
        )
        assert [e["name"] for e in reporter.events if e["type"] == "AttachmentAdded"] == ["early"]
        assert late_errors == []


class TestTheContextAfterTheEnd:
    """`TrialContext` between the call of a task and the end of its trial, and after it."""

    @staticmethod
    def context() -> tuple[TrialContext, list[tuple[str, Any]]]:
        sent: list[tuple[str, Any]] = []
        return TrialContext("a", 1, lambda name, value: sent.append((name, value))), sent

    @staticmethod
    def state(ctx: TrialContext) -> tuple[Any, ...]:
        return (ctx._usage.snapshot(), ctx._metrics, ctx._attachments, ctx.trace_id)

    def test_does_nothing_for_a_call_after_the_end_and_does_not_check_its_arguments(self) -> None:
        ctx, sent = self.context()
        ctx._end()

        # Each argument is wrong. A call after the end is not an error: the task may be a thread
        # that nobody waits for.
        ctx.add_usage(input_tokens=-1)
        ctx.metric("m", math.nan)
        ctx.attach("a", object())
        ctx.attach(5, 1)  # type: ignore[arg-type]
        ctx.trace_id = 5  # type: ignore[assignment]

        assert (self.state(ctx), sent) == ((TokenUsage(0, 0), {}, [], None), [])

    @pytest.mark.parametrize(
        "call",
        [
            lambda ctx: ctx.add_usage(input_tokens=5),
            lambda ctx: ctx.metric("m", 1),
            lambda ctx: ctx.attach("a", 1),
            lambda ctx: setattr(ctx, "trace_id", "t"),
        ],
        ids=["add_usage", "metric", "attach", "trace_id"],
    )
    def test_does_nothing_when_the_trial_ends_between_the_check_of_a_call_and_its_lock(
        self, call: Callable[[TrialContext], None]
    ) -> None:
        ctx, sent = self.context()
        ctx._lock = EndsWhenLocked(ctx)  # type: ignore[assignment]

        call(ctx)

        assert (self.state(ctx), sent) == ((TokenUsage(0, 0), {}, [], None), [])

    def test_calls_an_end_callback_when_the_trial_ends_and_at_once_when_it_ended_already(
        self,
    ) -> None:
        ctx, _ = self.context()
        calls: list[str] = []

        ctx._at_end(lambda: calls.append("first"))
        assert calls == []
        ctx._end()
        assert calls == ["first"]
        ctx._at_end(lambda: calls.append("late"))
        assert calls == ["first", "late"]
        ctx._end()

        # A second end calls nothing again.
        assert calls == ["first", "late"]

    @pytest.mark.parametrize("value", [True, "1", None, [1], math.inf])
    def test_refuses_a_metric_that_is_not_a_finite_number(self, value: Any) -> None:
        ctx, _ = self.context()

        with pytest.raises(ValueError, match=r'^metric "m": .* is not a finite number$'):
            ctx.metric("m", value)

        assert self.state(ctx) == (TokenUsage(0, 0), {}, [], None)

    @pytest.mark.parametrize("counts", [(True, 0), (0, True), ("5", 0), (0, [1]), (-1, 0)])
    def test_refuses_token_counts_that_are_not_numbers_from_zero(
        self, counts: tuple[Any, Any]
    ) -> None:
        ctx, _ = self.context()

        with pytest.raises(ValueError, match=r"^add_usage: token counts must be finite and >= 0"):
            ctx.add_usage(*counts)

        assert self.state(ctx) == (TokenUsage(0, 0), {}, [], None)


class EndsWhenLocked:
    """A lock that lets the trial end when a call takes it: the race of a thread that passed the
    check of the call just before the end."""

    def __init__(self, ctx: TrialContext) -> None:
        self._ctx = ctx

    def __enter__(self) -> EndsWhenLocked:
        self._ctx._ended = True
        return self

    def __exit__(self, *error: object) -> None:
        return None


class TestCancellation:
    @asynctest
    async def test_cancelling_the_run_cancels_the_task_and_still_finishes_the_run(self) -> None:
        entered = asyncio.Event()
        cancelled = asyncio.Event()
        closed: list[str] = []
        reporter = MemoryReporter()

        class Closing(MemoryReporter):
            def close(self) -> None:
                closed.append("closed")

        async def task(_: str, ctx: TrialContext) -> str:
            entered.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                raise
            return RIGHT

        running = asyncio.ensure_future(
            run_eval(single_case_eval(task), reporters=[reporter, Closing()])
        )
        await entered.wait()
        running.cancel()
        with pytest.raises(asyncio.CancelledError):
            await running
        assert cancelled.is_set()
        completed = reporter.events[-1]
        assert completed["type"] == "RunCompleted"
        assert completed["summary"]["ok"] is False
        assert completed["summary"]["stoppedBy"] == "signal"
        assert closed == ["closed"]

    @asynctest
    async def test_cancelling_one_case_cancels_its_task_and_stops_the_run(self) -> None:
        entered = asyncio.Event()
        cancelled = asyncio.Event()
        reporter = MemoryReporter()

        async def task(_: str, ctx: TrialContext) -> str:
            entered.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                raise
            return RIGHT

        definition = single_case_eval(task)
        run = await start_run(definition, reporters=[reporter])
        running = asyncio.ensure_future(run.run_case(definition.dataset.cases[0]))
        await entered.wait()
        running.cancel()
        with pytest.raises(asyncio.CancelledError):
            await running
        assert cancelled.is_set()
        result = await run.finish()
        # The run records nothing for the case: no result, and no CaseCompleted event.
        assert result.cases == ()
        assert "TrialCompleted" not in reporter.types()
        assert "CaseCompleted" not in reporter.types()
        # No case failed, but the run lost one, so it must not look clean.
        assert result.summary.stopped_by == "signal"
        assert result.summary.ok is False
        completed = reporter.events[-1]
        assert completed["type"] == "RunCompleted"
        assert completed["summary"]["ok"] is False
        assert completed["summary"]["stoppedBy"] == "signal"

    @asynctest
    async def test_a_run_that_lost_a_cancelled_case_is_not_ok_when_every_other_case_passed(
        self,
    ) -> None:
        entered = asyncio.Event()

        async def task(case_id: str, ctx: TrialContext) -> str:
            if case_id == "hangs":
                entered.set()
                await asyncio.Event().wait()
            return RIGHT

        definition, _ = scripted_eval(
            {"fine": ["pass"], "hangs": ["pass"]},
            task=task,
            checks=[rate("all pass").at_least(1)],
        )
        fine, hangs = definition.dataset.cases
        run = await start_run(definition)
        await run.run_case(fine)
        running = asyncio.ensure_future(run.run_case(hangs))
        await entered.wait()
        running.cancel()
        with pytest.raises(asyncio.CancelledError):
            await running

        result = await run.finish()

        assert [(c.case_id, c.outcome) for c in result.cases] == [("fine", "pass")]
        # The check over all cases is partial: one case has no result.
        assert [c.outcome for c in result.checks] == ["skip"]
        assert result.summary.stopped_by == "signal"
        assert result.summary.ok is False

    @asynctest
    async def test_the_first_cause_stays_when_a_cancelled_case_follows_a_filter_error(self) -> None:
        entered = asyncio.Event()

        async def task(_: str, ctx: TrialContext) -> str:
            entered.set()
            await asyncio.Event().wait()
            return RIGHT

        definition, _ = scripted_eval({"bad": ["pass"], "hangs": ["pass"]}, task=task)
        bad, hangs = definition.dataset.cases
        run = await start_run(definition, filter=filter_that_raises_for("bad"))
        with pytest.raises(RuntimeError, match="bad filter"):
            await run.run_case(bad)
        running = asyncio.ensure_future(run.run_case(hangs))
        await entered.wait()
        running.cancel()
        with pytest.raises(asyncio.CancelledError):
            await running

        result = await run.finish()

        assert result.summary.stopped_by == "error"

    @asynctest
    async def test_a_task_that_cancels_itself_ends_its_trial_in_error_and_is_no_signal(
        self,
    ) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            raise asyncio.CancelledError

        result = await run_eval(single_case_eval(task))
        assert result.cases[0].outcome == "error"
        assert (result.cases[0].reason or "").startswith("CancelledError: ")
        # The cancellation came from inside the trial, not from outside: no one stopped the run.
        assert result.summary.stopped_by is None

    @asynctest
    async def test_cancelling_the_run_stops_each_running_case_and_starts_no_queued_one(
        self,
    ) -> None:
        reporter = MemoryReporter()
        started: list[str] = []
        cancelled: list[str] = []
        both_run = asyncio.Event()

        async def task(case_id: str, ctx: TrialContext) -> str:
            started.append(case_id)
            if len(started) == 2:
                both_run.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.append(case_id)
                raise
            return RIGHT

        definition, _ = scripted_eval({case: ["pass"] for case in "abcd"}, task=task)
        running = asyncio.ensure_future(run_eval(definition, concurrency=2, reporters=[reporter]))
        await both_run.wait()

        running.cancel()
        with pytest.raises(asyncio.CancelledError):
            await running

        assert sorted(cancelled) == ["a", "b"]
        assert started == ["a", "b"]
        completed = reporter.events[-1]
        assert completed["type"] == "RunCompleted"
        assert (completed["summary"]["ok"], completed["summary"]["stoppedBy"]) == (False, "signal")


class TestWhatTheLoopReportsAboutATrial:
    """The event loop reports a task that failed and that nobody read, and a callback that
    raised. It only logs them, so a test has to ask `loop_problems`."""

    @pytest.mark.parametrize("ignores_the_cancellation", [False, True])
    @asynctest
    async def test_reports_nothing_for_the_task_that_a_timeout_left_behind(
        self, *, ignores_the_cancellation: bool
    ) -> None:
        problems = loop_problems()
        release = asyncio.Event()

        async def task(_: str, ctx: TrialContext) -> str:
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                if not ignores_the_cancellation:
                    raise
            # A task that ignored the cancellation goes on, and fails after its trial ended.
            await release.wait()
            raise ValueError("late")

        # A real 10 ms wait: the trial must time out before the task ends.
        result = await run_eval(single_case_eval(task), trial_timeout_ms=10)
        release.set()
        for _ in range(3):
            await asyncio.sleep(0)
        gc.collect()

        assert result.cases[0].outcome == "error"
        assert problems == []

    @asynctest
    async def test_reports_nothing_for_a_scorer_that_fails_after_its_trial_ended(self) -> None:
        problems = loop_problems()
        release = asyncio.Event()
        ignored = asyncio.Event()

        class Unreachable:
            version = "1"

            def __init__(self, name: str, *, stubborn: bool) -> None:
                self.name = name
                self.stubborn = stubborn

            async def score(self, case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
                if self.stubborn:
                    try:
                        await asyncio.Event().wait()
                    except asyncio.CancelledError:
                        ignored.set()  # The trial ended, and the scorer goes on.
                    await release.wait()
                raise InfrastructureError(f"{self.name} is unreachable")

        async def task(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(
            single_case_eval(
                task,
                scorers=[Unreachable("one", stubborn=False), Unreachable("two", stubborn=True)],
            )
        )
        await asyncio.wait_for(ignored.wait(), LOOP_LIMIT_S)
        release.set()
        for _ in range(3):
            await asyncio.sleep(0)

        # The first scorer ended the trial. The second one failed after that, and nobody reads
        # its error.
        assert result.cases[0].reason == "InfrastructureError: one is unreachable"
        del result
        gc.collect()
        assert problems == []

    @asynctest
    async def test_a_scorer_that_raises_a_cancellation_ends_the_trial_in_error(self) -> None:
        class Cancels:
            name = "cancels"
            version = "1"

            async def score(self, case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
                raise asyncio.CancelledError

        async def task(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(single_case_eval(task, scorers=[Cancels()]))

        case = result.cases[0]
        assert (case.outcome, case.reason) == (
            "error",
            "CancelledError: the task or a scorer was cancelled",
        )
        # The cancellation came from inside the trial: no one stopped the run.
        assert result.summary.stopped_by is None

    @pytest.mark.parametrize(
        ("input_tokens", "output_tokens", "usage"),
        [(1, 0, TokenUsage(1, 0)), (0, 1, TokenUsage(0, 1)), (0, 0, None)],
    )
    @asynctest
    async def test_records_the_usage_of_a_single_token_of_either_kind_and_none_for_no_token(
        self, input_tokens: int, output_tokens: int, usage: TokenUsage | None
    ) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.add_usage(input_tokens, output_tokens)
            return RIGHT

        result = await run_eval(single_case_eval(task))

        assert result.cases[0].trials[0].usage == usage


class TestConcurrency:
    @asynctest
    async def test_runs_up_to_concurrency_cases_at_a_time(self) -> None:
        running = peak = 0
        gate = asyncio.Event()

        async def task(_: str, ctx: TrialContext) -> str:
            nonlocal running, peak
            running += 1
            peak = max(peak, running)
            if running == 2:
                gate.set()
            await gate.wait()
            running -= 1
            return RIGHT

        definition, _ = scripted_eval({name: ["pass"] for name in "abcde"}, task=task)
        await run_eval(definition, concurrency=2)
        assert peak == 2

    @asynctest
    async def test_runs_every_case_at_once_for_an_infinite_concurrency(self) -> None:
        running = peak = 0
        gate = asyncio.Event()

        async def task(_: str, ctx: TrialContext) -> str:
            nonlocal running, peak
            running += 1
            peak = max(peak, running)
            if running == 5:
                gate.set()
            await gate.wait()
            return RIGHT

        definition, _ = scripted_eval({name: ["pass"] for name in "abcde"}, task=task)
        await run_eval(definition, concurrency=math.inf)
        assert peak == 5

    @asynctest
    async def test_keeps_the_dataset_order_in_the_results(self) -> None:
        last_ended = asyncio.Event()
        ended: list[str] = []

        async def task(case_id: str, ctx: TrialContext) -> str:
            # The first case ends last: it waits until the last case ended.
            if case_id == "a":
                await last_ended.wait()
            ended.append(case_id)
            if case_id == "c":
                last_ended.set()
            return RIGHT

        definition, _ = scripted_eval({name: ["pass"] for name in "abc"}, task=task)
        result = await run_eval(definition, concurrency=3)
        assert ended[-1] == "a"
        assert [c.case_id for c in result.cases] == ["a", "b", "c"]


class TestValidation:
    @pytest.mark.parametrize(
        ("overrides", "message"),
        [
            ({"name": ""}, 'name must be a non-empty string, got ""'),
            ({"name": 3}, "name must be a non-empty string, got 3"),
            ({"scorers": []}, 'eval "single" needs at least one scorer'),
            # The dataset comes before the policy, as in TypeScript: the first problem wins.
            (
                {"dataset": Dataset(id="empty", cases=[]), "trials": 0},
                'dataset "empty" has no cases',
            ),
            (
                {"scorers": [named_scorer("")]},
                'scorers[0].name must be a non-empty string, got ""',
            ),
            (
                {"scorers": [named_scorer("a"), named_scorer("b", "")]},
                'scorers[1].version must be a non-empty string, got ""',
            ),
            (
                {"scorers": [named_scorer("a"), named_scorer("b"), named_scorer("a")]},
                'two scorers are named "a"; give each a name',
            ),
            (
                {"checks": [replace(rate("valid").at_least(1), name="")]},
                'checks[0].name must be a non-empty string, got ""',
            ),
            (
                {"checks": [rate("a").at_least(1), rate("a").at_least(1)]},
                'two checks are named "a"; give each a name',
            ),
            (
                {"dataset": Dataset(id="", cases=[EvalCase(id="a", input="")])},
                'dataset.id must be a non-empty string, got ""',
            ),
            (
                {"dataset": Dataset(id="empty", cases=[])},
                'dataset "empty" has no cases',
            ),
            (
                {
                    "dataset": Dataset(
                        id="d", cases=[EvalCase(id="a", input=""), EvalCase(id="", input="")]
                    )
                },
                'dataset.cases[1].id must be a non-empty string, got ""',
            ),
            (
                {
                    "dataset": Dataset(
                        id="d", cases=[EvalCase(id="a", input=""), EvalCase(id="a", input="")]
                    )
                },
                'dataset "d" has two cases with id "a"',
            ),
            (
                {"dataset": Dataset(id="d", cases=[EvalCase(id="a", input="", tags="abc")])},
                'dataset.cases[0].tags must be a list or tuple of strings, got "abc"',
            ),
            (
                {
                    "dataset": Dataset(
                        id="d",
                        cases=[
                            EvalCase(id="a", input=""),
                            EvalCase(id="b", input="", tags=["x", 1]),  # type: ignore[list-item]
                        ],
                    )
                },
                'dataset.cases[1].tags must be a list or tuple of strings, got ["x",1]',
            ),
        ],
    )
    @asynctest
    async def test_rejects_a_definition_that_is_not_valid_before_the_run_starts(
        self, overrides: dict[str, Any], message: str
    ) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            return RIGHT

        reporter = MemoryReporter()
        definition = single_case_eval(task, **overrides)
        with pytest.raises(TypeError, match=re.escape(message)):
            await run_eval(definition, reporters=[reporter])
        assert reporter.events == []

    @pytest.mark.parametrize(
        ("options", "message"),
        [
            ({"partial_checks": "fial"}, "partial_checks must be 'skip' or 'fail', got \"fial\""),
            ({"partial_checks": 1}, "partial_checks must be 'skip' or 'fail', got 1"),
            ({"concurrency": math.nan}, "concurrency must be an integer >= 1 or math.inf, got NaN"),
            ({"concurrency": 0}, "concurrency must be an integer >= 1 or math.inf, got 0"),
            ({"concurrency": 1.5}, "concurrency must be an integer >= 1 or math.inf, got 1.5"),
            ({"concurrency": True}, "concurrency must be an integer >= 1 or math.inf, got true"),
            (
                {"trial_timeout_ms": 0},
                "trial_timeout_ms must be an integer from 1 to 2147483647, got 0",
            ),
            ({"trial_timeout_ms": math.inf}, "trial_timeout_ms must be an integer from 1 to"),
            ({"trial_timeout_ms": 20.5}, "trial_timeout_ms must be an integer from 1 to"),
            ({"trial_timeout_ms": 3_000_000_000}, "trial_timeout_ms must be an integer from 1 to"),
            ({"token_budget": 0}, "token_budget must be a positive integer, got 0"),
            ({"token_budget": 1.5}, "token_budget must be a positive integer, got 1.5"),
            ({"token_budget": math.nan}, "token_budget must be a positive integer, got NaN"),
        ],
    )
    @asynctest
    async def test_rejects_an_option_that_is_out_of_range(
        self, options: dict[str, Any], message: str
    ) -> None:
        definition, _ = scripted_eval({"a": ["pass"]})
        with pytest.raises(ValueError, match=re.escape(message)):
            await run_eval(definition, **options)

    @pytest.mark.parametrize(
        ("labels", "message"),
        [
            ({"n": 1}, "labels.n must be a string, got 1"),
            ({"model": "m", "commit": None}, "labels.commit must be a string, got null"),
            ("abc", 'labels must be a dict of strings, got "abc"'),
            (["a", "b"], 'labels must be a dict of strings, got ["a","b"]'),
            ({1: "a"}, 'labels must be a dict of strings, got {"1":"a"}'),
        ],
    )
    @asynctest
    async def test_rejects_labels_that_are_not_strings(self, labels: Any, message: str) -> None:
        definition, _ = scripted_eval({"a": ["pass"]})
        with pytest.raises(TypeError, match=re.escape(message)):
            await run_eval(definition, labels=labels)

    @asynctest
    async def test_accepts_labels_that_are_empty(self) -> None:
        for labels in ({}, {"commit": ""}):
            reporter = MemoryReporter()
            definition, _ = scripted_eval({"a": ["pass"]})
            await run_eval(definition, labels=labels, reporters=[reporter])
            assert reporter.events[0]["labels"] == labels

    @pytest.mark.parametrize(
        ("policy", "message"),
        [
            ({"trials": 0}, "trials must be an integer >= 1, got 0"),
            ({"trials": "3"}, 'trials must be an integer >= 1, got "3"'),
            ({"trials": True}, "trials must be an integer >= 1, got true"),
            ({"error_retries": -1}, "error_retries must be an integer >= 0, got -1"),
            (
                {"trials": 3, "verdict": AtLeast(4)},
                "verdict needs 4 passes, but there are 3 trials",
            ),
            (
                {"trials": 3, "verdict": AtLeast(0)},
                "verdict.n must be an integer >= 1, got 0",
            ),
            (
                {"trials": 3, "verdict": AtLeast(-1)},
                "verdict.n must be an integer >= 1, got -1",
            ),
            (
                {"trials": 3, "verdict": AtLeast(1.5)},  # type: ignore[arg-type]
                "verdict.n must be an integer >= 1, got 1.5",
            ),
            (
                {"trials": 3, "verdict": AtLeast(math.nan)},  # type: ignore[arg-type]
                "verdict.n must be an integer >= 1, got NaN",
            ),
            (
                {"trials": 3, "verdict": AtLeast(math.inf)},  # type: ignore[arg-type]
                "verdict.n must be an integer >= 1, got Infinity",
            ),
            (
                {"trials": 3, "verdict": "mostly"},
                "verdict must be 'all', 'majority' or AtLeast(n), got \"mostly\"",
            ),
            (
                {"trials": 3, "verdict": AtLeast("2")},  # type: ignore[arg-type]
                "verdict must be 'all', 'majority' or AtLeast(n), got AtLeast(n='2')",
            ),
        ],
    )
    @asynctest
    async def test_rejects_a_policy_that_is_not_valid(
        self, policy: dict[str, Any], message: str
    ) -> None:
        definition, _ = scripted_eval({"a": ["pass"]}, **policy)
        with pytest.raises(ValueError, match=re.escape(message)):
            await run_eval(definition)

    @pytest.mark.parametrize(
        ("early_stop", "text"),
        [("false", '"false"'), (0, "0"), (1, "1"), ([], "[]")],
    )
    @asynctest
    async def test_rejects_an_early_stop_that_is_not_a_bool_with_a_type_error(
        self, early_stop: Any, text: str
    ) -> None:
        reporter = MemoryReporter()
        definition, calls = scripted_eval({"a": ["pass"]}, early_stop=early_stop)
        message = f"early_stop must be a boolean, got {text}"
        with pytest.raises(TypeError, match=re.escape(message)):
            await run_eval(definition, reporters=[reporter])
        assert reporter.events == []
        assert calls == {}

    @pytest.mark.parametrize("n", [0, -1, 1.5, math.nan, math.inf])
    @asynctest
    async def test_rejects_an_at_least_that_is_not_a_positive_integer_and_writes_no_event(
        self, n: Any
    ) -> None:
        reporter = MemoryReporter()
        definition, _ = scripted_eval({"a": ["pass"]}, trials=3, verdict=AtLeast(n))
        with pytest.raises(ValueError, match=r"verdict\.n must be an integer >= 1"):
            await run_eval(definition, reporters=[reporter])
        assert reporter.events == []

    @asynctest
    async def test_an_eval_without_a_policy_gets_the_default_one(self) -> None:
        reporter = MemoryReporter()
        definition, _ = scripted_eval({"a": ["pass"]})
        await run_eval(definition, reporters=[reporter])
        assert reporter.events[0]["policy"] == {
            "trials": 1,
            "verdict": "all",
            "earlyStop": True,
            "errorRetries": 0,
        }

    @asynctest
    async def test_records_the_policy_with_every_field(self) -> None:
        reporter = MemoryReporter()
        definition, _ = scripted_eval(
            {"a": ["pass"]}, trials=3, verdict=AtLeast(2), early_stop=False, error_retries=1
        )
        await run_eval(definition, reporters=[reporter])
        assert reporter.events[0]["policy"] == {
            "trials": 3,
            "verdict": {"atLeast": 2},
            "earlyStop": False,
            "errorRetries": 1,
        }

    @asynctest
    async def test_the_default_options_are_valid_for_start_run_too(self) -> None:
        definition, _ = scripted_eval({"good": ["pass"], "bad": ["fail"]})
        run = await start_run(definition)
        for case in definition.dataset.cases:
            await run.run_case(case)
        assert (await run.finish()).summary.cases["pass"] == 1


class TestDatasetId:
    """The id of a dataset is optional. Its default is the name of the eval."""

    @staticmethod
    def definition(dataset: Dataset[str, str]) -> EvalDefinition[str, str, str]:
        """An eval named `tickets` with this dataset. Its task answers `right`."""

        async def task(_: str, ctx: TrialContext) -> str:
            return RIGHT

        return single_case_eval(task, name="tickets", dataset=dataset)

    @staticmethod
    async def recorded(definition: EvalDefinition[str, str, str]) -> tuple[str, str]:
        """The dataset id of the `RunStarted` event, and the one of the result."""
        reporter = MemoryReporter()  # It checks each event against the schema.
        result = await run_eval(definition, reporters=[reporter])
        assert result.reporter_errors == ()
        started = reporter.events[0]
        assert started["type"] == "RunStarted"
        return started["dataset"]["id"], result.dataset_id

    @pytest.mark.parametrize(
        ("dataset_id", "expected"), [(None, "tickets"), ("tickets-v1", "tickets-v1")]
    )
    @asynctest
    async def test_is_the_eval_name_for_none_and_else_the_id_of_the_dataset(
        self, dataset_id: str | None, expected: str
    ) -> None:
        definition = self.definition(Dataset(id=dataset_id, cases=ONE_CASE))
        assert await self.recorded(definition) == (expected, expected)

    @asynctest
    async def test_is_the_eval_name_when_the_dataset_has_no_id(self) -> None:
        definition = self.definition(Dataset(cases=ONE_CASE))
        assert await self.recorded(definition) == ("tickets", "tickets")

    @asynctest
    async def test_is_the_same_for_start_run(self) -> None:
        run = await start_run(self.definition(Dataset(cases=ONE_CASE)))
        await run.run_case(ONE_CASE[0])
        assert (await run.finish()).dataset_id == "tickets"

    @asynctest
    async def test_names_the_dataset_by_the_eval_name_in_the_errors_about_its_cases(self) -> None:
        with pytest.raises(TypeError, match=re.escape('dataset "tickets" has no cases')):
            await run_eval(self.definition(Dataset(cases=[])))
        twice = self.definition(Dataset(cases=[*ONE_CASE, *ONE_CASE]))
        message = 'dataset "tickets" has two cases with id "a"'
        with pytest.raises(TypeError, match=re.escape(message)):
            await run_eval(twice)

    @pytest.mark.parametrize(("dataset_id", "text"), [("", '""'), (5, "5")])
    @asynctest
    async def test_does_not_take_the_eval_name_for_an_id_that_is_not_text(
        self, dataset_id: Any, text: str
    ) -> None:
        definition = self.definition(Dataset(id=dataset_id, cases=ONE_CASE))
        message = f"dataset.id must be a non-empty string, got {text}"
        with pytest.raises(TypeError, match=re.escape(message)):
            await run_eval(definition)

    def test_takes_its_arguments_by_keyword(self) -> None:
        # `Dataset(id, cases)` was positional before the id became optional: it must not give a
        # dataset whose id is the list of cases. A type checker refuses the call too, so call it
        # through `Any`.
        positional: Any = Dataset
        with pytest.raises(TypeError, match="positional argument"):
            positional("tickets-v1", ONE_CASE)


class TestStartRun:
    @asynctest
    async def test_runs_each_case_once_and_finishes_once(self) -> None:
        definition, _ = scripted_eval({"a": ["pass"]})
        run = await start_run(definition)
        first = definition.dataset.cases[0]
        await run.run_case(first)
        with pytest.raises(RuntimeError, match="already started"):
            await run.run_case(first)
        one, two = await asyncio.gather(run.finish(), run.finish())
        assert one == two
        assert one is not two
        with pytest.raises(RuntimeError, match="is finished"):
            await run.run_case(first)

    @asynctest
    async def test_starts_no_new_trial_after_finish(self) -> None:
        entered = asyncio.Event()
        release = asyncio.Event()
        calls = 0

        async def task(_: str, ctx: TrialContext) -> str:
            nonlocal calls
            calls += 1
            entered.set()
            await release.wait()
            return RIGHT

        definition = single_case_eval(task, trials=5, early_stop=False)
        run = await start_run(definition)
        running = asyncio.ensure_future(run.run_case(definition.dataset.cases[0]))
        await entered.wait()
        await run.finish()
        release.set()
        await running
        assert calls == 1

    @asynctest
    async def test_does_not_record_a_case_that_ends_after_finish(self) -> None:
        entered = asyncio.Event()
        release = asyncio.Event()

        async def task(_: str, ctx: TrialContext) -> str:
            entered.set()
            await release.wait()
            return RIGHT

        reporter = MemoryReporter()
        definition = single_case_eval(task)
        run = await start_run(definition, reporters=[reporter])
        running = asyncio.ensure_future(run.run_case(definition.dataset.cases[0]))
        await entered.wait()
        result = await run.finish()
        release.set()
        await running
        assert result.cases == ()
        assert reporter.types()[-1] == "RunCompleted"
        assert "CaseCompleted" not in reporter.types()

    @asynctest
    async def test_finishing_a_run_that_ran_no_case_leaves_the_cases_out(self) -> None:
        definition, _ = scripted_eval({"a": ["pass"], "b": ["pass"]})
        run = await start_run(definition)
        await run.run_case(definition.dataset.cases[1])
        result = await run.finish()
        assert [c.case_id for c in result.cases] == ["b"]

    @asynctest
    async def test_rejects_a_second_call_for_a_case_that_still_runs(self) -> None:
        entered = asyncio.Event()
        release = asyncio.Event()
        calls = 0

        async def task(_: str, ctx: TrialContext) -> str:
            nonlocal calls
            calls += 1
            entered.set()
            await release.wait()
            return RIGHT

        definition = single_case_eval(task)
        case = definition.dataset.cases[0]
        run = await start_run(definition)
        first = asyncio.ensure_future(run.run_case(case))
        await entered.wait()
        with pytest.raises(RuntimeError, match="already started"):
            await run.run_case(case)
        release.set()
        assert (await first).outcome == "pass"
        assert calls == 1
        # The refused call is a mistake of the caller: it does not stop the run.
        result = await run.finish()
        assert [c.case_id for c in result.cases] == ["only"]
        assert result.summary.ok is True
        assert result.summary.stopped_by is None


class TestBudgetUsage:
    @pytest.mark.parametrize(
        ("budget", "expected"),
        [
            (3, (("pass", "skip"), TokenUsage(2, 1), "tokenBudget")),
            (6, (("pass", "pass"), TokenUsage(4, 2), None)),
        ],
    )
    @asynctest
    async def test_budget_uses_rounded_task_and_scorer_totals(
        self, budget: int, expected: tuple[tuple[str, str], TokenUsage, str | None]
    ) -> None:
        calls: list[str] = []

        async def task(_: str, ctx: TrialContext) -> str:
            calls.append(ctx.case_id)
            ctx.add_usage(input_tokens=1.5, cost=0.01)
            return RIGHT

        class Spending:
            name = "spending"
            version = "1"

            def score(self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
                ctx.add_usage(output_tokens=0.5)
                return ScoreValue(1, passed=True)

        definition, _ = scripted_eval(
            {"a": ["pass"], "b": ["pass"]}, task=task, scorers=[Spending()]
        )
        reporter = MemoryReporter()
        result = await run_eval(definition, token_budget=budget, reporters=[reporter])
        outcomes, usage, stopped_by = expected

        assert [case.outcome for case in result.cases] == list(outcomes)
        assert calls == ["a", "b"][: usage.output_tokens]
        assert result.summary.usage == usage
        assert result.summary.usage_by is not None
        assert result.summary.usage_by.task == TokenUsage(
            usage.input_tokens, 0, cost=0.01 * len(calls)
        )
        assert result.summary.usage_by.scorers == TokenUsage(0, len(calls))
        assert result.summary.stopped_by == stopped_by
        assert result.summary.ok is (stopped_by is None)
        assert reporter.events[-1]["summary"]["usage"] == {
            "inputTokens": usage.input_tokens,
            "outputTokens": usage.output_tokens,
        }


class TestSkipAfterUsage:
    @asynctest
    async def test_counts_the_tokens_in_the_summary_although_the_trial_has_no_result(self) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.add_usage(input_tokens=7, output_tokens=3)
            ctx.skip("login failed")

        result = await run_eval(single_case_eval(task))
        case = result.cases[0]
        assert (case.outcome, case.reason, case.trials) == ("skip", "login failed", ())
        assert result.summary.usage == TokenUsage(7, 3)

    @asynctest
    async def test_counts_the_tokens_of_a_trial_that_a_scorer_skipped(self) -> None:
        class Skipping:
            name = "skipping"
            version = "1"

            def score(self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
                ctx.skip("no reference answer")

        async def task(_: str, ctx: TrialContext) -> str:
            ctx.add_usage(input_tokens=4)
            return RIGHT

        result = await run_eval(single_case_eval(task, scorers=[Skipping()]))
        assert (result.cases[0].outcome, result.cases[0].reason) == ("skip", "no reference answer")
        assert result.summary.usage == TokenUsage(4, 0)

    @asynctest
    async def test_counts_the_tokens_toward_the_budget_so_the_next_case_is_skipped(self) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.add_usage(input_tokens=10)
            ctx.skip("setup failed")

        definition, _ = scripted_eval({"a": ["pass"], "b": ["pass"]}, task=task)
        result = await run_eval(definition, token_budget=10)
        assert [(c.outcome, c.reason) for c in result.cases] == [
            ("skip", "setup failed"),
            ("skip", "token budget of 10 reached"),
        ]
        assert result.summary.ok is False
        assert result.summary.stopped_by == "tokenBudget"

    @asynctest
    async def test_adds_no_tokens_when_the_task_skips_without_any(self) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.skip("login failed")

        result = await run_eval(single_case_eval(task))
        assert result.summary.usage == TokenUsage(0, 0)


class TestSkipAfterAVerdict:
    """A trial that ends in `ctx.skip` after the counted trials decided the verdict does not change
    it, with the early stop on or off. While the verdict is open, the skip ends the case in
    `skip`.
    """

    @staticmethod
    async def case_of(script: list[Any], **policy: Any) -> CaseResult:
        definition, _ = scripted_eval({"only": script}, **policy)
        return (await run_eval(definition)).cases[0]

    @pytest.mark.parametrize(
        ("script", "policy", "outcome", "counts"),
        [
            (["fail", "skip"], {"trials": 2}, "fail", (0, 1)),
            (["pass", "pass", "skip"], {"trials": 3, "verdict": "majority"}, "pass", (2, 0)),
            (["fail", "fail", "skip"], {"trials": 3, "verdict": "majority"}, "fail", (0, 2)),
            (["pass", "pass", "skip"], {"trials": 3, "verdict": AtLeast(2)}, "pass", (2, 0)),
            (["fail", "error", "skip"], {"trials": 2, "error_retries": 1}, "fail", (0, 1)),
            (["pass", "fail", "skip"], {"trials": 3, "verdict": "majority"}, "skip", (1, 1)),
            (["pass", "skip"], {"trials": 3, "verdict": "majority"}, "skip", (1, 0)),
            (["error", "skip"], {"trials": 2, "error_retries": 1}, "skip", (0, 0)),
            (["skip"], {"trials": 2}, "skip", (0, 0)),
        ],
        ids=[
            "a failure that makes `all` fail",
            "two passes that make a majority of three",
            "two failures that make a majority of three fail",
            "two passes that make at least two of three",
            "an error between the failure and the skip",
            "a pass and a failure that leave the majority open",
            "a pass that leaves the majority open",
            "an error, which does not count, then the skip",
            "a skip in the first trial",
        ],
    )
    @asynctest
    async def test_keeps_a_verdict_that_is_decided_and_skips_while_it_is_open(
        self, script: list[Any], policy: dict[str, Any], outcome: str, counts: tuple[int, int]
    ) -> None:
        case = await self.case_of(script, early_stop=False, **policy)

        assert (case.outcome, (case.passes, case.failures)) == (outcome, counts)

    @asynctest
    async def test_gives_a_decided_case_the_reason_of_its_verdict_and_no_trial_for_the_skip(
        self,
    ) -> None:
        case = await self.case_of(["fail", "skip"], trials=2, early_stop=False)

        assert case.reason == "0 of 1 trials passed, needs 2; equals: expected right, got wrong"
        assert [trial.outcome for trial in case.trials] == ["fail"]

    @asynctest
    async def test_gives_an_open_case_the_reason_of_the_skip(self) -> None:
        case = await self.case_of(["pass", "skip"], trials=3, verdict="majority", early_stop=False)

        assert case.reason == "scripted skip in only trial 2"

    @pytest.mark.parametrize(
        ("script", "outcome", "reason"),
        [
            (["fail", "fail", "skip"], "xfail", "known bug"),
            (
                ["pass", "pass", "skip"],
                "xpass",
                "marked xfail (known bug) but passed; remove the mark",
            ),
        ],
    )
    @asynctest
    async def test_keeps_the_xfail_or_the_xpass_of_a_decided_verdict(
        self, script: list[Any], outcome: str, reason: str
    ) -> None:
        definition, _ = scripted_eval(
            {"only": script}, trials=3, verdict="majority", early_stop=False
        )
        marked = Dataset(id="x", cases=[replace(definition.dataset.cases[0], xfail="known bug")])

        result = await run_eval(replace(definition, dataset=marked))

        assert (result.cases[0].outcome, result.cases[0].reason) == (outcome, reason)

    @asynctest
    async def test_is_ok_when_the_decided_verdict_is_a_pass_and_not_when_it_is_a_fail(self) -> None:
        passing, _ = scripted_eval(
            {"only": ["pass", "pass", "skip"]}, trials=3, verdict="majority", early_stop=False
        )
        failing, _ = scripted_eval({"only": ["fail", "skip"]}, trials=2, early_stop=False)

        assert (await run_eval(passing)).summary.ok is True
        assert (await run_eval(failing)).summary.ok is False

    @asynctest
    async def test_counts_the_tokens_of_the_skipped_trial_and_names_no_cause_for_a_stop(
        self,
    ) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            if ctx.trial == 1:
                ctx.add_usage(input_tokens=4, output_tokens=1)
                return "wrong"
            ctx.add_usage(input_tokens=10, output_tokens=5)
            return ctx.skip("rate limit")

        # The skipped trial uses the rest of the budget. It does not keep another trial from
        # starting: the skip ends the case, so the budget is no cause.
        result = await run_eval(single_case_eval(task, trials=2, early_stop=False), token_budget=20)

        assert result.cases[0].outcome == "fail"
        assert result.summary.usage == TokenUsage(14, 6)
        assert result.summary.stopped_by is None

    @asynctest
    async def test_writes_no_result_for_the_skipped_trial_and_completes_the_case(self) -> None:
        reporter = MemoryReporter()
        definition, _ = scripted_eval({"only": ["fail", "skip"]}, trials=2, early_stop=False)

        await run_eval(definition, reporters=[reporter])

        assert reporter.types() == [
            "RunStarted",
            "CaseStarted",
            "TrialStarted",
            "AttachmentAdded",
            "TrialCompleted",
            "TrialStarted",
            "CaseCompleted",
            "RunCompleted",
        ]
        completed = reporter.events[-2]
        assert (completed["outcome"], completed["failures"]) == ("fail", 1)
        assert completed["inputHash"] == input_hash("only")

    @asynctest
    async def test_gives_every_script_the_outcome_that_the_early_stop_gives(self) -> None:
        # With the early stop on, no trial starts after the verdict is decided, so a skip after it
        # never happens. With the early stop off the skip happens, and the case must end as it ends
        # without it. Every script of the four steps, for four policies.
        policies: list[dict[str, Any]] = [
            {"trials": 2},
            {"trials": 3, "verdict": "majority"},
            {"trials": 3, "verdict": AtLeast(2)},
            {"trials": 3, "verdict": "majority", "error_retries": 1},
        ]
        steps = ["pass", "fail", "skip", "error"]
        decided_then_skipped = 0
        for policy in policies:
            length = policy["trials"] + policy.get("error_retries", 0)
            for script in itertools.product(steps, repeat=length):
                stopped_early = await self.case_of(list(script), **policy)
                every_trial = await self.case_of(list(script), early_stop=False, **policy)
                assert every_trial.outcome == stopped_early.outcome, (policy, script)
                if "skip" in script and every_trial.outcome != "skip":
                    decided_then_skipped += 1

        assert decided_then_skipped > 0


class TestDurations:
    @asynctest
    async def test_measures_a_trial_and_a_run_with_the_clock_in_milliseconds(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # Work advances a nonzero clock; internal clock reads do not advance time.
        clock = SimpleNamespace(now=10.0)
        clock.perf_counter = lambda: clock.now
        monkeypatch.setattr("trialkit.core._run.time", clock)
        monkeypatch.setattr("trialkit.core._trial.time", clock)

        async def task(_: str, ctx: TrialContext) -> str:
            clock.now = 10.125
            return RIGHT

        async def passing(*_: Any) -> ScoreValue:
            clock.now = 10.25
            return ScoreValue(1, passed=True)

        def finish_checks(_: Any) -> ScoreValue:
            clock.now = 12.5
            return ScoreValue(1, passed=True)

        definition = replace(
            single_case_eval(task),
            scorers=[SimpleNamespace(name="clock", version="1", score=passing)],
            checks=[SimpleNamespace(name="clock", evaluate=finish_checks)],
        )
        result = await run_eval(definition)

        assert result.cases[0].trials[0].duration_ms == 250.0
        assert result.summary.duration_ms == 2500.0

    @asynctest
    async def test_run_timer_wakes_recheck_the_run_clock(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        now = 0.0
        clock = SimpleNamespace(perf_counter=lambda: now)
        for module in ("_run", "_trial", "_context"):
            monkeypatch.setattr(f"trialkit.core.{module}.time", clock)
        loop = asyncio.get_running_loop()
        call_later = loop.call_later
        wakes: list[tuple[float, Callable[..., object], tuple[Any, ...], asyncio.TimerHandle]] = []

        def record_wake(
            delay: float, callback: Callable[..., object], *args: Any, **kwargs: Any
        ) -> asyncio.TimerHandle:
            if isinstance(getattr(callback, "__self__", None), run_module.Run):
                handle = call_later(LOOP_LIMIT_S, callback, *args, **kwargs)
                wakes.append((delay, callback, args, handle))
                return handle
            return call_later(delay, callback, *args, **kwargs)

        monkeypatch.setattr(loop, "call_later", record_wake)

        async def task(_: str, ctx: TrialContext) -> str:
            return RIGHT

        definition = single_case_eval(task)
        run = await start_run(definition, run_timeout_ms=50)
        try:
            # A loop-clock wake is not proof that the run's own clock passed its deadline.
            for elapsed in (0.049, 0.050):
                now = elapsed
                _, callback, args, handle = wakes.pop(0)
                handle.cancel()
                callback(*args)
                assert not run._guard.signal.done()
                assert len(wakes) == 1
                assert wakes[0][0] > 0
            now = 0.051
            _, callback, args, handle = wakes.pop(0)
            handle.cancel()
            callback(*args)
            assert run._guard.signal.done()
            assert wakes == []
            case = await run.run_case(definition.dataset.cases[0])
            assert case.outcome == "skip"
            result = await run.finish()
            assert result.summary.stopped_by == "runTimeout"
            assert result.reporter_errors == ()
        finally:
            await run.finish()


class TestACaseThatTheRunCutsShort:
    @asynctest
    async def test_ends_a_case_that_the_budget_stopped_before_its_verdict_in_skip(self) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.add_usage(input_tokens=10)
            return RIGHT

        definition = single_case_eval(task, trials=3, early_stop=False)

        result = await run_eval(definition, token_budget=10)

        case = result.cases[0]
        assert (case.outcome, case.reason) == (
            "skip",
            "token budget of 10 reached before the verdict",
        )
        assert (case.passes, len(case.trials)) == (1, 1)
        assert result.summary.stopped_by == "tokenBudget"
        assert result.summary.ok is False

    @asynctest
    async def test_ends_a_case_that_finish_cut_short_in_error_and_not_in_skip(self) -> None:
        entered = asyncio.Event()
        release = asyncio.Event()

        async def task(_: str, ctx: TrialContext) -> str:
            entered.set()
            await release.wait()
            return RIGHT

        definition = single_case_eval(task, trials=2, early_stop=False)
        run = await start_run(definition)
        running = asyncio.ensure_future(run.run_case(definition.dataset.cases[0]))
        await entered.wait()
        finished = await run.finish()
        release.set()

        case = await running

        # No budget stopped the case, and no trial errored: the run ended before the verdict.
        # The run did not record it, and it started no second trial.
        assert (case.outcome, case.reason) == ("error", "run finished before the verdict")
        assert (case.passes, len(case.trials)) == (1, 1)
        assert finished.cases == ()
        assert finished.summary.stopped_by is None

    @pytest.mark.parametrize(
        ("script", "policy", "reason"),
        [
            pytest.param(["pass"], {}, "run finished before the verdict", id="no trial erred"),
            pytest.param(
                ["error"],
                {},
                "run finished before the verdict; last error: InfrastructureError: boom",
                id="the last trial erred",
            ),
            pytest.param(
                ["error", "pass"],
                {},
                "run finished before the verdict",
                id="a later trial superseded the error",
            ),
            pytest.param(
                ["throw"],
                {"verdict": "majority"},
                "run finished before the verdict",
                id="the last trial failed with an error of the task",
            ),
            pytest.param(
                ["error"],
                {"error_retries": 0},
                "InfrastructureError: boom",
                id="the errors used up the retries",
            ),
        ],
    )
    @asynctest
    async def test_names_the_error_of_the_last_trial_only_when_that_trial_erred(
        self, script: list[str], policy: dict[str, Any], reason: str
    ) -> None:
        entered = asyncio.Event()
        release = asyncio.Event()

        async def task(_: str, ctx: TrialContext) -> str:
            if ctx.trial == len(script):
                # The last trial of the script waits for `finish()`.
                entered.set()
                await release.wait()
            step = script[ctx.trial - 1]
            if step == "error":
                raise InfrastructureError("boom")
            if step == "throw":
                raise TypeError("bad json")
            return RIGHT

        definition = single_case_eval(task, **{"trials": 3, "error_retries": 1, **policy})
        run = await start_run(definition)
        running = asyncio.ensure_future(run.run_case(definition.dataset.cases[0]))
        await entered.wait()
        await run.finish()
        release.set()

        case = await running

        assert (case.outcome, case.reason) == ("error", reason)


class TestTraceId:
    @pytest.mark.parametrize(
        ("value", "text"),
        [(42, "42"), (True, "true"), (b"abc", "b'abc'"), ({"id": "x"}, '{"id":"x"}')],
    )
    @asynctest
    async def test_ends_the_trial_in_error_when_the_task_sets_a_value_that_is_not_a_string(
        self, value: Any, text: str
    ) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.trace_id = value
            return RIGHT

        reporter = MemoryReporter()  # It checks each event against the schema.
        result = await run_eval(single_case_eval(task), reporters=[reporter])
        assert result.cases[0].outcome == "error"
        assert result.cases[0].reason == f"TypeError: ctx.trace_id must be a string, got {text}"
        assert result.cases[0].trials[0].trace_id is None
        assert result.reporter_errors == ()

    @asynctest
    async def test_lets_the_task_handle_the_error_the_refused_value_keeps_the_earlier_one(
        self,
    ) -> None:
        seen: list[object] = []

        async def task(_: str, ctx: TrialContext) -> str:
            ctx.trace_id = "first"
            try:
                ctx.trace_id = 5  # type: ignore[assignment]
            except TypeError as error:
                seen.append(error)
            seen.append(ctx.trace_id)
            return RIGHT

        trial = (await run_eval(single_case_eval(task))).cases[0].trials[0]
        assert isinstance(seen[0], TypeError)
        assert seen[1] == "first"
        assert (trial.outcome, trial.trace_id) == ("pass", "first")

    @asynctest
    async def test_none_clears_it_and_an_empty_string_is_a_string(self) -> None:
        async def clearing(_: str, ctx: TrialContext) -> str:
            ctx.trace_id = "first"
            ctx.trace_id = None
            return RIGHT

        async def empty(_: str, ctx: TrialContext) -> str:
            ctx.trace_id = ""
            return RIGHT

        assert (await run_eval(single_case_eval(clearing))).cases[0].trials[0].trace_id is None
        assert (await run_eval(single_case_eval(empty))).cases[0].trials[0].trace_id == ""

    @asynctest
    async def test_ignores_an_assignment_after_the_trial_ended_also_a_wrong_one(self) -> None:
        late = asyncio.Event()
        errors: list[BaseException] = []

        async def task(_: str, ctx: TrialContext) -> str:
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.Event().wait()  # A task that ignores the cancellation goes on.
            try:
                ctx.trace_id = 5  # type: ignore[assignment]
            except TypeError as error:
                errors.append(error)
            late.set()
            return RIGHT

        # A real 10 ms wait: the trial must time out before the task sets the value.
        result = await run_eval(single_case_eval(task), trial_timeout_ms=10)
        await asyncio.wait_for(late.wait(), timeout=LOOP_LIMIT_S)
        assert errors == []
        assert result.cases[0].trials[0].trace_id is None


class TestScorersOfOneTrial:
    @asynctest
    async def test_run_at_the_same_time_and_stop_when_one_of_them_raises_infrastructure(
        self,
    ) -> None:
        cancelled = asyncio.Event()

        class Stuck:
            name = "stuck"
            version = "1"

            async def score(
                self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext
            ) -> ScoreValue:
                try:
                    await asyncio.Event().wait()  # A model call that waits for its reply.
                except asyncio.CancelledError:
                    cancelled.set()
                    raise
                return ScoreValue(1.0, passed=True)

        class Unreachable:
            name = "unreachable"
            version = "1"

            def score(self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
                raise ConnectionError("the judge cannot be reached")

        async def task(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(single_case_eval(task, scorers=[Stuck(), Unreachable()]))
        assert (result.cases[0].outcome, result.cases[0].reason) == (
            "error",
            "ConnectionError: the judge cannot be reached",
        )
        await asyncio.wait_for(cancelled.wait(), timeout=LOOP_LIMIT_S)

    @asynctest
    async def test_a_scorer_that_raises_another_error_has_a_failing_score_and_the_others_finish(
        self,
    ) -> None:
        threw = asyncio.Event()

        class Late:
            name = "late"
            version = "1"

            async def score(
                self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext
            ) -> ScoreValue:
                await threw.wait()
                await asyncio.sleep(0)  # One more turn of the loop after the other scorer raised.
                return ScoreValue(1.0, passed=True, reason="finished")

        class Throws:
            name = "throws"
            version = "1"

            async def score(
                self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext
            ) -> ScoreValue:
                threw.set()
                raise RuntimeError("case has no expected value")

        async def task(_: str, ctx: TrialContext) -> str:
            return RIGHT

        reporter = MemoryReporter()
        result = await run_eval(
            single_case_eval(task, scorers=[Late(), Throws()]), reporters=[reporter]
        )

        (case,) = result.cases
        assert (case.outcome, case.passes, case.failures, case.errors) == ("fail", 0, 1, 0)
        assert case.reason == "0 of 1 trials passed, needs 1; throws: case has no expected value"
        (trial,) = case.trials
        # The scorer that raised has a failing score under its own name, and no error is on the
        # trial. The other scorer ran to its end.
        assert [(s.name, s.version, s.value, s.passed, s.reason) for s in trial.scores] == [
            ("late", "1", 1.0, True, "finished"),
            ("throws", "1", 0.0, False, "case has no expected value"),
        ]
        assert trial.error is None

    @asynctest
    async def test_a_scorer_that_skips_ends_the_case_in_skip(self) -> None:
        class Skipping:
            name = "skipping"
            version = "1"

            def score(self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
                ctx.skip("no reference answer")

        async def task(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(single_case_eval(task, scorers=[Skipping(), equals]))
        assert (result.cases[0].outcome, result.cases[0].reason) == ("skip", "no reference answer")

    @asynctest
    async def test_a_case_passes_only_when_every_scorer_passes(self) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(
            single_case_eval(task, scorers=[equals, named_scorer("also")]),
            reporters=[MemoryReporter()],
        )
        assert result.cases[0].outcome == "pass"
        assert [s.name for s in result.cases[0].trials[0].scores] == ["equals", "also"]


class TestEvents:
    @asynctest
    async def test_emits_schema_valid_events_in_order(self) -> None:
        reporter = MemoryReporter()
        definition, _ = scripted_eval({"a": ["fail", "pass"]}, trials=2, verdict=AtLeast(1))
        await run_eval(definition, reporters=[reporter], labels={"commit": "abc"})
        assert reporter.types() == [
            "RunStarted",
            "CaseStarted",
            "TrialStarted",
            "AttachmentAdded",
            "TrialCompleted",
            "TrialStarted",
            "AttachmentAdded",
            "TrialCompleted",
            "CaseCompleted",
            "RunCompleted",
        ]
        assert len({event["runId"] for event in reporter.events}) == 1
        assert reporter.events[0]["labels"] == {"commit": "abc"}
        assert reporter.events[0]["library"] == {"name": "trialkit-core", "version": VERSION}

    @asynctest
    async def test_time_has_milliseconds_and_ends_with_z(self) -> None:
        reporter = MemoryReporter()
        definition, _ = scripted_eval({"a": ["pass"]})
        await run_eval(definition, reporters=[reporter])
        for event in reporter.events:
            assert len(event["time"]) == len("2026-11-01T10:11:12.345Z")
            assert event["time"].endswith("Z")

    @asynctest
    async def test_validates_every_kind_of_event_against_the_schema(self) -> None:
        reporter = MemoryReporter()
        definition, _ = scripted_eval(
            {"good": ["pass"], "bad": ["fail"], "broken": ["error"], "known": ["fail"]},
            checks=[rate("all").at_least(1)],
        )
        cases = [
            *(replace(c, xfail="bug") if c.id == "known" else c for c in definition.dataset.cases),
            EvalCase(id="later", input="later", skip="not ready"),
        ]
        inner = cast("Callable[[str, TrialContext], Awaitable[str]]", definition.task)

        async def task(case_id: str, ctx: TrialContext) -> str:
            ctx.attach("nothing", None)
            ctx.add_usage(input_tokens=3.4, output_tokens=1)
            ctx.metric("latencyMs", 1.5)
            ctx.trace_id = "trace"
            return await inner(case_id, ctx)

        await run_eval(
            replace(definition, dataset=Dataset(id="all-kinds", cases=cases), task=task),
            reporters=[reporter],
        )
        assert sorted(set(reporter.types())) == sorted(
            [
                "AttachmentAdded",
                "CaseCompleted",
                "CaseStarted",
                "CheckCompleted",
                "RunCompleted",
                "RunStarted",
                "TrialCompleted",
                "TrialStarted",
            ]
        )
        attachment = next(
            e for e in reporter.events if e["type"] == "AttachmentAdded" and e["name"] == "nothing"
        )
        assert attachment["value"] is None

    @asynctest
    async def test_a_trial_that_errors_has_the_error_and_no_scores_in_its_event(self) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            raise ConnectionError("refused") from KeyError("key")

        reporter = MemoryReporter()
        await run_eval(single_case_eval(task), reporters=[reporter])
        trial = next(e for e in reporter.events if e["type"] == "TrialCompleted")
        assert trial["outcome"] == "error"
        assert trial["scores"] == []
        assert trial["error"]["name"] == "ConnectionError"
        assert trial["error"]["message"] == "refused"
        assert trial["error"]["cause"]["name"] == "KeyError"
        assert "ConnectionError: refused" in trial["error"]["stack"]

    @asynctest
    async def test_a_trial_that_fails_because_the_task_raised_has_the_error_and_no_scores(
        self,
    ) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            raise ValueError("bad input") from KeyError("key")

        reporter = MemoryReporter()
        result = await run_eval(single_case_eval(task), reporters=[reporter])
        trial = next(e for e in reporter.events if e["type"] == "TrialCompleted")
        assert trial["outcome"] == "fail"
        assert trial["scores"] == []
        assert trial["error"]["name"] == "ValueError"
        assert trial["error"]["message"] == "bad input"
        assert trial["error"]["cause"]["name"] == "KeyError"
        assert "ValueError: bad input" in trial["error"]["stack"]
        case = result.cases[0]
        assert (case.outcome, case.passes, case.failures, case.errors) == ("fail", 0, 1, 0)
        assert case.reason == "0 of 1 trials passed, needs 1; ValueError: bad input"


class TestInputHash:
    """`CaseCompleted.inputHash`: the hash of the input of a case that ran."""

    @staticmethod
    async def run_one(
        case: EvalCase[str, str], **options: Any
    ) -> tuple[dict[str, Any], str | None]:
        reporter = MemoryReporter()

        async def task(text: str, ctx: TrialContext) -> str:
            if text == "throw":
                raise ConnectionError("connection refused")
            if text == "skip":
                ctx.skip("no account")
            return RIGHT

        definition = EvalDefinition(
            name="hashed",
            dataset=Dataset(cases=[case]),
            task=task,
            scorers=[equals],
        )
        result = await run_eval(definition, reporters=[reporter], **options)
        (event,) = [e for e in reporter.events if e["type"] == "CaseCompleted"]
        return event, result.cases[0].input_hash

    @asynctest
    async def test_is_the_hash_of_the_canonical_json_of_the_input_of_a_case_that_ran(self) -> None:
        event, recorded = await self.run_one(EvalCase(id="a", input="in", expected=RIGHT))

        assert event["inputHash"] == recorded == input_hash("in")
        assert recorded == "sha256:" + sha256_hex(canonical_json("in"))

    @pytest.mark.parametrize("text", ["throw", "skip"])
    @asynctest
    async def test_is_there_also_when_the_case_ended_in_error_or_skipped_while_it_ran(
        self, text: str
    ) -> None:
        event, recorded = await self.run_one(EvalCase(id="a", input=text))

        assert event["outcome"] in ("error", "skip")
        assert event["inputHash"] == recorded == input_hash(text)

    @pytest.mark.parametrize(
        "options",
        [{"filter": lambda case: False}, {"token_budget": 1}],
        ids=["a filter", "the token budget"],
    )
    @asynctest
    async def test_is_missing_for_a_case_that_was_skipped_before_it_ran(
        self, options: dict[str, Any]
    ) -> None:
        async def spend(text: str, ctx: TrialContext) -> str:
            ctx.add_usage(input_tokens=5)
            return RIGHT

        reporter = MemoryReporter()
        definition = EvalDefinition(
            name="hashed",
            dataset=Dataset(
                cases=[
                    EvalCase(id="first", input="in", expected=RIGHT),
                    EvalCase(id="second", input="in", expected=RIGHT),
                ]
            ),
            task=spend,
            scorers=[equals],
        )

        result = await run_eval(definition, reporters=[reporter], **options)

        skipped = [case for case in result.cases if case.outcome == "skip"]
        assert skipped
        for case in skipped:
            assert case.input_hash is None
        events = [e for e in reporter.events if e["type"] == "CaseCompleted"]
        assert all("inputHash" not in e for e in events if e["outcome"] == "skip")

    @asynctest
    async def test_is_missing_for_a_case_that_the_dataset_marks_skip(self) -> None:
        event, recorded = await self.run_one(EvalCase(id="a", input="in", skip="not ready"))

        assert event["outcome"] == "skip"
        assert "inputHash" not in event
        assert recorded is None

    @asynctest
    async def test_is_the_same_for_all_the_trials_of_a_case_and_for_equal_inputs(self) -> None:
        reporter = MemoryReporter()
        definition = EvalDefinition(
            name="hashed",
            dataset=Dataset(
                cases=[
                    EvalCase(id="a", input={"x": 1, "y": [1, 2]}, expected=RIGHT),
                    EvalCase(id="b", input={"y": [1, 2], "x": 1}, expected=RIGHT),
                ]
            ),
            task=lambda _, ctx: RIGHT,
            scorers=[equals],
            trials=3,
            early_stop=False,
        )

        await run_eval(definition, reporters=[reporter])

        hashes = [e["inputHash"] for e in reporter.events if e["type"] == "CaseCompleted"]
        assert hashes[0] == hashes[1]


@dataclass
class Settings:
    model: str


CONFIG = {"model": "openai:gpt-5", "effort": "low", "systemPrompt": "Label the ticket."}


class TestConfig:
    """`RunStarted.config` and `RunStarted.configHash`: the settings that a run tests."""

    @staticmethod
    async def started(**options: Any) -> dict[str, Any]:
        """The `RunStarted` event of a run of one case that passes, as JSON."""
        reporter = MemoryReporter()
        definition, _ = scripted_eval({"a": ["pass"]})
        await run_eval(definition, reporters=[reporter], **options)
        return reporter.events[0]

    @staticmethod
    async def refused(config: Any) -> TypeError:
        """The error of a run that gets this config. The run emits no event and calls no task."""
        reporter = MemoryReporter()
        definition, calls = scripted_eval({"a": ["pass"]})

        with pytest.raises(TypeError) as raised:
            await run_eval(definition, reporters=[reporter], config=config)

        assert reporter.events == []
        assert calls == {}
        assert_frames_of_core_are_hidden(raised.value)
        return raised.value

    @asynctest
    async def test_records_the_config_and_the_hash_of_its_canonical_json(self) -> None:
        started = await self.started(config=CONFIG)

        assert started["config"] == CONFIG
        assert started["configHash"] == "sha256:" + sha256_hex(canonical_json(CONFIG))
        assert started["configHash"] == config_hash(CONFIG)

    @pytest.mark.parametrize("options", [{}, {"config": None}], ids=["omitted", "None"])
    @asynctest
    async def test_has_neither_field_when_the_run_has_no_config(
        self, options: dict[str, Any]
    ) -> None:
        started = await self.started(**options)

        assert "config" not in started
        assert "configHash" not in started

    @asynctest
    async def test_records_an_empty_config_as_a_config(self) -> None:
        started = await self.started(config={})

        assert started["config"] == {}
        assert started["configHash"] == config_hash({})

    @asynctest
    async def test_gives_equal_configs_one_hash_whatever_the_order_of_the_keys(self) -> None:
        one = await self.started(config={"model": "m", "options": {"effort": "low", "n": 1}})
        again = await self.started(config={"options": {"n": 1, "effort": "low"}, "model": "m"})
        other = await self.started(config={"model": "m", "options": {"effort": "high", "n": 1}})

        assert one["runId"] != again["runId"]
        assert one["configHash"] == again["configHash"]
        assert one["configHash"] != other["configHash"]

    @asynctest
    async def test_records_the_keys_in_the_order_of_the_caller(self) -> None:
        started = await self.started(config={"z": 1, "a": {"y": 2, "b": 3}})

        assert list(started["config"]) == ["z", "a"]
        assert list(started["config"]["a"]) == ["y", "b"]

    @asynctest
    async def test_takes_any_mapping_and_records_a_dict(self) -> None:
        started = await self.started(config=MappingProxyType({"model": "m"}))

        assert started["config"] == {"model": "m"}
        assert started["configHash"] == config_hash({"model": "m"})

    @asynctest
    async def test_records_the_json_that_a_reader_reads_back_and_not_the_types_of_python(
        self,
    ) -> None:
        recorded: list[dict[str, Any]] = []

        class Keeping:
            def on_event(self, event: Event) -> None:
                if event["type"] == "RunStarted":
                    recorded.append(event["config"])

        definition, _ = scripted_eval({"a": ["pass"]})

        await run_eval(definition, reporters=[Keeping()], config={"tools": ("a", "b")})

        assert recorded == [{"tools": ["a", "b"]}]
        assert type(recorded[0]["tools"]) is list

    @asynctest
    async def test_records_a_copy_that_the_caller_cannot_change_after_the_call(self) -> None:
        recorded: list[dict[str, Any]] = []

        class Keeping:
            def on_event(self, event: Event) -> None:
                if event["type"] == "RunStarted":
                    recorded.append(event["config"])

        config: dict[str, Any] = {"model": "m", "tools": ["search"]}
        definition, _ = scripted_eval({"a": ["pass"]})

        run = await start_run(definition, reporters=[Keeping()], config=config)
        # No reporter has the event yet: the loop has not run since `start_run` emitted it.
        config["model"] = "changed"
        config["tools"].append("calc")
        for case in definition.dataset.cases:
            await run.run_case(case)
        await run.finish()

        assert recorded == [{"model": "m", "tools": ["search"]}]

    @asynctest
    async def test_records_a_copy_that_a_reporter_cannot_use_to_change_the_dict_of_the_caller(
        self,
    ) -> None:
        class Altering:
            def on_event(self, event: Event) -> None:
                if event["type"] == "RunStarted":
                    event["config"]["model"] = "changed"
                    event["config"]["tools"].append("calc")

        config: dict[str, Any] = {"model": "m", "tools": ["search"]}
        definition, _ = scripted_eval({"a": ["pass"]})

        await run_eval(definition, reporters=[Altering()], config=config)
        second = await self.started(config=config)

        assert config == {"model": "m", "tools": ["search"]}
        assert second["config"] == {"model": "m", "tools": ["search"]}

    @pytest.mark.parametrize(
        ("config", "message"),
        [
            ("", 'config must be a JSON object, got ""'),
            ("model=gpt-5", 'config must be a JSON object, got "model=gpt-5"'),
            (0, "config must be a JSON object, got 0"),
            (1.5, "config must be a JSON object, got 1.5"),
            (math.nan, "config must be a JSON object, got NaN"),
            (False, "config must be a JSON object, got false"),
            ([], "config must be a JSON object, got []"),
            (["model"], 'config must be a JSON object, got ["model"]'),
            ({1: "a"}, 'config must be a JSON object, got {"1":"a"}'),
            (Settings("m"), "config must be a JSON object, got Settings(model='m')"),
        ],
        ids=[
            "an empty string",
            "a string",
            "zero",
            "a number",
            "NaN",
            "false",
            "an empty list",
            "a list",
            "a dict with a key that is not a string",
            "a dataclass",
        ],
    )
    @asynctest
    async def test_refuses_a_config_that_is_not_an_object_also_when_it_is_empty_or_false(
        self, config: Any, message: str
    ) -> None:
        assert str(await self.refused(config)) == message

    @pytest.mark.parametrize(
        ("config", "reason"),
        [
            ({"t": math.nan}, "NaN is not valid JSON"),
            ({"t": [1, {"u": math.inf}]}, "Infinity is not valid JSON"),
            ({"t": -math.inf}, "-Infinity is not valid JSON"),
            ({"s": {1, 2}}, "a set is not a JSON value"),
            ({"d": datetime(2026, 11, 1)}, "a datetime is not a JSON value"),
            ({"s": Settings("m")}, "a Settings is not a JSON value"),
            ({"k": {1: "a"}}, "an object key must be a string, not an int"),
            ({"s": "cut \ud83d"}, "a string has a lone surrogate"),
            ({"\ud83d": 1}, "a string has a lone surrogate"),
            ({"deep": nested(500, "arrays")}, "nested deeper than 500 levels"),
        ],
        ids=[
            "NaN",
            "Infinity in a list",
            "-Infinity",
            "a set",
            "a datetime",
            "a dataclass",
            "a key that is not a string",
            "a lone surrogate in a text",
            "a lone surrogate in a key",
            "too many levels",
        ],
    )
    @asynctest
    async def test_refuses_a_config_that_holds_what_json_cannot_write(
        self, config: Any, reason: str
    ) -> None:
        assert str(await self.refused(config)) == f"config must be JSON: {reason}"


class TestReporters:
    @asynctest
    async def test_disables_a_reporter_after_its_first_error_keeps_outcomes_and_closes_it(
        self,
    ) -> None:
        closed: list[bool] = []

        class Failing:
            def on_event(self, event: Event) -> None:
                if event["type"] == "CaseCompleted":
                    raise RuntimeError("disk full")

            def close(self) -> None:
                closed.append(True)

        definition, _ = scripted_eval({"a": ["pass"], "b": ["pass"]})
        result = await run_eval(definition, reporters=[Failing()])
        assert [c.outcome for c in result.cases] == ["pass", "pass"]
        assert [(e.name, e.message) for e in result.reporter_errors] == [
            ("RuntimeError", "disk full")
        ]
        assert closed == [True]

    @asynctest
    async def test_records_one_error_for_each_reporter_also_when_it_raises_as_it_closes(
        self,
    ) -> None:
        closed: list[str] = []

        class Failing:
            def __init__(self, name: str) -> None:
                self.name = name

            def on_event(self, event: Event) -> None:
                if event["type"] == "CaseCompleted":
                    raise RuntimeError(f"{self.name}: disk full")

            def close(self) -> None:
                closed.append(self.name)
                raise RuntimeError(f"{self.name}: cannot close")

        definition, _ = scripted_eval({"a": ["pass"], "b": ["pass"]})
        result = await run_eval(definition, reporters=[Failing("one"), Failing("two")])
        assert sorted(e.message for e in result.reporter_errors) == [
            "one: disk full",
            "two: disk full",
        ]
        assert sorted(closed) == ["one", "two"]

    @asynctest
    async def test_records_the_error_of_a_reporter_that_fails_only_when_it_closes(self) -> None:
        class Closing:
            def on_event(self, event: Event) -> None:
                return None

            def close(self) -> None:
                raise RuntimeError("upload failed")

        definition, _ = scripted_eval({"a": ["pass"]})
        result = await run_eval(definition, reporters=[Closing()])
        assert [e.message for e in result.reporter_errors] == ["upload failed"]

    @asynctest
    async def test_a_reporter_may_be_a_coroutine_function_and_the_run_waits_for_it(self) -> None:
        seen: list[str] = []
        closed: list[str] = []

        class Slow:
            async def on_event(self, event: Event) -> None:
                await asyncio.sleep(0)
                await asyncio.sleep(0)
                seen.append(event["type"])

            async def close(self) -> None:
                await asyncio.sleep(0)
                closed.append("closed")

        definition, _ = scripted_eval({"a": ["pass"]})
        result = await run_eval(definition, reporters=[Slow()])
        assert seen[0] == "RunStarted"
        assert seen[-1] == "RunCompleted"
        assert closed == ["closed"]
        assert result.reporter_errors == ()

    @asynctest
    async def test_gives_each_reporter_the_events_in_order_also_when_a_reporter_is_slow(
        self,
    ) -> None:
        slow: list[str] = []
        fast: list[str] = []

        class Slow:
            async def on_event(self, event: Event) -> None:
                for _ in range(3):
                    await asyncio.sleep(0)
                slow.append(event["type"])

        class Fast:
            def on_event(self, event: Event) -> None:
                fast.append(event["type"])

        definition, _ = scripted_eval({"a": ["pass"], "b": ["fail"]})
        await run_eval(definition, reporters=[Slow(), Fast()])
        assert slow == fast
        assert fast[0] == "RunStarted"
        assert fast[-1] == "RunCompleted"

    @asynctest
    async def test_a_reporter_that_several_runs_share_gets_one_close_for_each_run(self) -> None:
        events: list[tuple[str, str]] = []

        class Shared:
            def on_event(self, event: Event) -> None:
                events.append((event["runId"], event["type"]))

            def close(self) -> None:
                events.append(("-", "close"))

        shared = Shared()
        definition, _ = scripted_eval({"a": ["pass"]})
        await asyncio.gather(
            run_eval(definition, reporters=[shared]), run_eval(definition, reporters=[shared])
        )
        assert [e for e in events if e[1] == "close"] == [("-", "close")] * 2
        run_ids = {run_id for run_id, kind in events if kind == "RunStarted"}
        assert len(run_ids) == 2


class TestRobustness:
    @asynctest
    async def test_finishes_the_run_and_closes_reporters_before_it_raises_a_filter_error(
        self,
    ) -> None:
        reporter = MemoryReporter()
        definition, calls = scripted_eval(
            {"a": ["pass"], "b": ["pass"], "c": ["pass"], "d": ["pass"]}
        )

        with pytest.raises(RuntimeError, match="bad filter"):
            await run_eval(
                definition, filter=filter_that_raises_for("b"), concurrency=2, reporters=[reporter]
            )
        assert reporter.types()[-1] == "RunCompleted"
        summary = reporter.events[-1]["summary"]
        assert (summary["ok"], summary["stoppedBy"]) == (False, "error")
        assert "d" not in calls

    @asynctest
    async def test_cancels_a_case_that_still_runs_when_a_filter_raises_and_finishes_the_run(
        self,
    ) -> None:
        reporter = MemoryReporter()
        cancelled = asyncio.Event()

        async def task(case_id: str, ctx: TrialContext) -> str:
            try:
                await asyncio.Event().wait()  # The case that never ends.
            except asyncio.CancelledError:
                cancelled.set()
                raise
            return RIGHT

        definition, _ = scripted_eval({"stuck": ["pass"], "b": ["pass"]}, task=task)

        # The limit is there to fail the test, not to pass it.
        with pytest.raises(RuntimeError, match="bad filter"):
            await asyncio.wait_for(
                run_eval(
                    definition,
                    filter=filter_that_raises_for("b"),
                    concurrency=2,
                    reporters=[reporter],
                ),
                timeout=LOOP_LIMIT_S,
            )

        # The run does not leave the case that is stuck to run on: its task gets the cancellation.
        await asyncio.wait_for(cancelled.wait(), LOOP_LIMIT_S)
        summary = reporter.events[-1]["summary"]
        assert (reporter.events[-1]["type"], summary["ok"], summary["stoppedBy"]) == (
            "RunCompleted",
            False,
            "error",
        )

    @asynctest
    async def test_waits_for_the_cleanup_of_a_case_that_it_cancels_before_it_raises_a_filter_error(
        self,
    ) -> None:
        running, cleaning, release, cleaned = (asyncio.Event() for _ in range(4))

        async def task(case_id: str, ctx: TrialContext) -> str:
            if case_id == "b":
                await running.wait()  # Frees its slot, so that the filter reads case `c`.
                return RIGHT
            running.set()
            try:
                await asyncio.Event().wait()
            finally:
                cleaning.set()
                await release.wait()  # The cleanup of the application: it needs time.
                cleaned.set()
            return RIGHT

        definition, _ = scripted_eval({"a": ["pass"], "b": ["pass"], "c": ["pass"]}, task=task)
        raising = asyncio.ensure_future(
            run_eval(definition, filter=filter_that_raises_for("c"), concurrency=2)
        )
        try:
            await asyncio.wait_for(cleaning.wait(), LOOP_LIMIT_S)
            # Turns of the event loop, not a timer: no time passes that the 0.25 second grace of
            # the cleanup could use up. A run that does not wait for the cleanup is done within a
            # few turns.
            for _ in range(200):
                await asyncio.sleep(0)
            assert not raising.done(), "run_eval returned while a cancelled case was cleaning up"
            assert not cleaned.is_set()
        finally:
            release.set()
        with pytest.raises(RuntimeError, match="bad filter"):
            await asyncio.wait_for(raising, LOOP_LIMIT_S)
        assert cleaned.is_set()

    @asynctest
    async def test_writes_no_event_for_the_case_whose_filter_raised_and_the_run_is_not_ok(
        self,
    ) -> None:
        reporter = MemoryReporter()
        definition, _ = scripted_eval({"a": ["pass"], "b": ["pass"]})
        with pytest.raises(RuntimeError, match="bad filter"):
            await run_eval(definition, filter=filter_that_raises_for("b"), reporters=[reporter])
        assert {event["caseId"] for event in reporter.events if "caseId" in event} == {"a"}
        summary = reporter.events[-1]["summary"]
        counts = (summary["cases"]["pass"], summary["ok"], summary["stoppedBy"])
        assert counts == (1, False, "error")

    @asynctest
    async def test_marks_the_run_for_run_case_as_well_run_case_raises_and_finish_says_why(
        self,
    ) -> None:
        definition, _ = scripted_eval({"a": ["pass"], "b": ["pass"]})
        run = await start_run(definition, filter=filter_that_raises_for("b"))
        a, b = definition.dataset.cases
        await run.run_case(a)
        with pytest.raises(RuntimeError, match="bad filter"):
            await run.run_case(b)
        result = await run.finish()
        assert [c.case_id for c in result.cases] == ["a"]
        assert result.summary.ok is False
        assert result.summary.stopped_by == "error"

    @asynctest
    async def test_names_the_first_cause_when_the_budget_stopped_the_run_before_a_filter_error(
        self,
    ) -> None:
        async def task(case_id: str, ctx: TrialContext) -> str:
            ctx.add_usage(input_tokens=10)
            return RIGHT

        definition, _ = scripted_eval({"a": ["pass"], "b": ["pass"], "c": ["pass"]}, task=task)
        run = await start_run(definition, token_budget=10, filter=filter_that_raises_for("c"))
        a, b, c = definition.dataset.cases
        await run.run_case(a)
        await run.run_case(b)  # The budget skips it.
        with pytest.raises(RuntimeError, match="bad filter"):
            await run.run_case(c)
        assert (await run.finish()).summary.stopped_by == "tokenBudget"

    @asynctest
    async def test_turns_a_where_that_raises_into_a_check_error(self) -> None:
        def where(case: EvalCase[Any, Any]) -> bool:
            raise RuntimeError("bad where")

        definition, _ = scripted_eval({"a": ["pass"]}, checks=[rate("w", where=where).at_least(1)])
        result = await run_eval(definition)
        assert (result.checks[0].outcome, result.checks[0].reason) == (
            "error",
            "the check threw: bad where",
        )

    @asynctest
    async def test_records_an_error_with_its_cause_and_a_traceback(self) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            raise TypeError("fetch failed") from OSError("ECONNREFUSED")

        error = (await run_eval(single_case_eval(task))).cases[0].trials[0].error
        assert error is not None
        assert (error.name, error.message) == ("TypeError", "fetch failed")
        assert error.cause is not None
        assert (error.cause.name, error.cause.message) == ("OSError", "ECONNREFUSED")
        assert error.stack is not None
        assert "Traceback (most recent call last)" in error.stack

    @asynctest
    async def test_fails_and_does_not_crash_for_an_error_that_raises_on_access(self) -> None:
        class Hostile(Exception):
            def __str__(self) -> str:
                raise RuntimeError("str is hostile")

        async def task(_: str, ctx: TrialContext) -> str:
            raise Hostile

        result = await run_eval(single_case_eval(task))
        assert result.cases[0].outcome == "fail"
        assert (result.cases[0].reason or "").startswith("0 of 1 trials passed, needs 1; Hostile: ")

    @asynctest
    async def test_records_an_infrastructure_error_like_any_other_error(self) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            raise InfrastructureError("judge returned 503")

        result = await run_eval(single_case_eval(task))
        assert result.cases[0].outcome == "error"
        assert result.cases[0].reason == "InfrastructureError: judge returned 503"

    @asynctest
    async def test_a_task_that_raises_a_base_exception_other_than_a_stop_fails_the_trial(
        self,
    ) -> None:
        class Outcome(BaseException):
            """Like the exceptions of pytest, which are not `Exception`."""

        async def task(_: str, ctx: TrialContext) -> str:
            raise Outcome("failed outside")

        result = await run_eval(single_case_eval(task))
        assert result.cases[0].outcome == "fail"
        assert result.cases[0].reason == "0 of 1 trials passed, needs 1; Outcome: failed outside"


class TestUsageThatIsNotGiven:
    @asynctest
    async def test_counts_zero_for_a_kind_of_token_that_the_task_does_not_give(self) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.add_usage(input_tokens=2)
            ctx.add_usage(output_tokens=3)
            return RIGHT

        result = await run_eval(single_case_eval(task))

        assert result.cases[0].trials[0].usage == TokenUsage(2, 3)


class TestTheFramesOfCoreInTheErrorOfATrial:
    @asynctest
    async def test_hides_them_in_the_error_of_a_task_and_in_the_error_of_a_scorer(self) -> None:
        async def raises(_: str, ctx: TrialContext) -> str:
            raise ValueError("the task")

        async def passes(_: str, ctx: TrialContext) -> str:
            return RIGHT

        class Unreachable:
            name = "judge"
            version = "1"

            async def score(self, case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
                raise InfrastructureError("the judge cannot be reached")

        for definition in (
            single_case_eval(raises),
            single_case_eval(passes, scorers=[Unreachable()]),
        ):
            trial = (await run_eval(definition)).cases[0].trials[0]
            assert trial.exception is None
            assert trial.error is not None
            assert trial.error.stack is not None

            # Only an adapter retains exceptions to show their original frames.
            suite = create_suite(definition)
            with pytest.raises((AssertionError, InfrastructureError)):
                await suite.tests[0].run()
            assert suite._run is not None
            retained = (await suite._run._finish_once()).cases[0].trials[0]
            assert retained._original_exception is not None
            assert_frames_of_core_are_hidden(retained._original_exception)
            await suite.close()


class TestABudgetThatStopsACaseWhoseVerdictIsDecided:
    @asynctest
    async def test_keeps_the_verdict_and_names_the_budget_as_the_reason_that_the_run_stopped(
        self,
    ) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.add_usage(input_tokens=10)
            return "wrong"

        # One failing trial decides the verdict `all`. Early stop is off, so the case wants more
        # trials, and the budget does not let them start.
        result = await run_eval(single_case_eval(task, trials=3, early_stop=False), token_budget=10)

        assert result.cases[0].outcome == "fail"
        assert result.summary.stopped_by == "tokenBudget"
