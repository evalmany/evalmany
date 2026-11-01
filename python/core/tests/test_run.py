"""Tests of `run_eval` and `start_run`. They mirror `packages/core/test/run.test.ts`."""

from __future__ import annotations

import asyncio
import contextlib
import math
import re
from dataclasses import replace
from typing import Any

import pytest

from python.core.tests.support import (
    MemoryReporter,
    asynctest,
    equals,
    named_scorer,
    scripted_eval,
    single_case_eval,
)
from trialkit.core import (
    AtLeast,
    Attachment,
    Dataset,
    EvalCase,
    Event,
    InfrastructureError,
    ScoreValue,
    TokenUsage,
    TrialContext,
    TrialPolicy,
    rate,
    run_eval,
    start_run,
)

RIGHT = "right"


async def never(_: str, ctx: TrialContext) -> str:
    """A subject that waits for ever, as a call to a model that does not answer."""
    await asyncio.Event().wait()
    return RIGHT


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
        assert result.cases[2].reason == "RuntimeError: scripted error in broken trial 1"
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
    async def test_skips_marked_and_filtered_cases_without_calling_the_subject(self) -> None:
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
    async def test_skips_the_case_when_the_subject_calls_ctx_skip(self) -> None:
        async def subject(_: str, ctx: TrialContext) -> str:
            ctx.skip("login failed")

        result = await run_eval(single_case_eval(subject))
        assert (result.cases[0].outcome, result.cases[0].reason) == ("skip", "login failed")

    @asynctest
    async def test_a_subject_that_catches_exception_does_not_swallow_ctx_skip(self) -> None:
        async def subject(_: str, ctx: TrialContext) -> str:
            try:
                ctx.skip("setup failed")
            except Exception:
                return RIGHT

        result = await run_eval(single_case_eval(subject))
        assert result.cases[0].outcome == "skip"

    @asynctest
    async def test_accepts_a_subject_that_returns_its_output_without_awaiting(self) -> None:
        def subject(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(single_case_eval(subject))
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
                return ScoreValue(1.0, True)

        async def subject(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(single_case_eval(subject, scorers=[Slow()]))
        assert result.cases[0].outcome == "pass"

    @asynctest
    async def test_records_attachments_usage_metrics_and_the_trace_id_on_the_trial(self) -> None:
        async def subject(_: str, ctx: TrialContext) -> str:
            ctx.attach("request", {"prompt": "p"})
            ctx.add_usage(input_tokens=10, output_tokens=2)
            ctx.add_usage(input_tokens=5)
            ctx.metric("latencyMs", 12.5)
            ctx.metric("latencyMs", 13)
            ctx.trace_id = "trace-1"
            return RIGHT

        trial = (await run_eval(single_case_eval(subject))).cases[0].trials[0]
        assert trial.attachments == (Attachment("request", {"prompt": "p"}),)
        assert trial.usage == TokenUsage(15, 2)
        assert trial.metrics == {"latencyMs": 13}
        assert trial.trace_id == "trace-1"

    @asynctest
    async def test_gives_the_trial_number_and_the_case_id_to_the_subject(self) -> None:
        seen: list[tuple[str, int]] = []

        async def subject(_: str, ctx: TrialContext) -> str:
            seen.append((ctx.case_id, ctx.attempt))
            return "wrong"

        policy = TrialPolicy(attempts=2, early_stop=False)
        await run_eval(single_case_eval(subject, policy=policy))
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
        async def subject(_: str, ctx: TrialContext) -> str:
            ctx.add_usage(input_tokens=counts[0], output_tokens=counts[1])
            ctx.add_usage(input_tokens=1)
            return RIGHT

        result = await run_eval(single_case_eval(subject))
        usage = result.summary.usage
        assert (usage.input_tokens, usage.output_tokens) == (expected[0] + 1, expected[1])

    @pytest.mark.parametrize(
        ("input_tokens", "output_tokens"), [(-1, 0), (0, -0.5), (math.nan, 0), (0, math.inf)]
    )
    @asynctest
    async def test_negative_or_non_finite_token_usage_is_a_subject_bug(
        self, input_tokens: float, output_tokens: float
    ) -> None:
        async def subject(_: str, ctx: TrialContext) -> str:
            ctx.add_usage(input_tokens=input_tokens, output_tokens=output_tokens)
            return RIGHT

        result = await run_eval(single_case_eval(subject))
        assert result.cases[0].outcome == "error"
        assert "add_usage: token counts must be finite and >= 0" in (result.cases[0].reason or "")

    @asynctest
    async def test_a_metric_that_is_not_finite_is_a_subject_bug(self) -> None:
        async def subject(_: str, ctx: TrialContext) -> str:
            ctx.metric("latency", math.nan)
            return RIGHT

        result = await run_eval(single_case_eval(subject))
        assert 'metric "latency": NaN is not a finite number' in (result.cases[0].reason or "")


class TestInvalidScores:
    @staticmethod
    async def run_with(result: object) -> tuple[str, str | None]:
        class Scoring:
            name = "scoring"
            version = "1"

            def score(self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> Any:
                return result

        async def subject(_: str, ctx: TrialContext) -> str:
            return RIGHT

        run = await run_eval(
            single_case_eval(subject, scorers=[Scoring()]), reporters=[MemoryReporter()]
        )
        assert run.reporter_errors == ()
        return run.cases[0].outcome, run.cases[0].reason

    @pytest.mark.parametrize(
        ("result", "problem"),
        [
            (ScoreValue(2.0, True), "value 2; it must be from 0 to 1"),
            (ScoreValue(-0.1, True), "value -0.1; it must be from 0 to 1"),
            (ScoreValue(math.nan, True), "value NaN; it must be from 0 to 1"),
            (ScoreValue(True, True), "value true; it must be from 0 to 1"),
            (ScoreValue("1", True), 'value "1"; it must be from 0 to 1'),  # type: ignore[arg-type]
            (ScoreValue(1.0, "yes"), 'passed "yes"; it must be a boolean'),  # type: ignore[arg-type]
            (ScoreValue(1.0, 1), "passed 1; it must be a boolean"),  # type: ignore[arg-type]
            (ScoreValue(1.0, True, 42), "reason 42; it must be a string"),  # type: ignore[arg-type]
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
                return ScoreValue(1, True, "why", {"k": 1})

        async def subject(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(single_case_eval(subject, scorers=[Wordy()]))
        (score,) = result.cases[0].trials[0].scores
        assert (score.name, score.version, score.value, score.passed) == ("real", "2", 1, True)
        assert (score.reason, score.data) == ("why", {"k": 1})


class TestTimeouts:
    @asynctest
    async def test_ends_a_slow_trial_in_error_even_if_the_subject_ignores_the_cancellation(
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
    async def test_cancels_the_task_of_the_subject_when_the_trial_times_out(self) -> None:
        cancelled = asyncio.Event()

        async def subject(_: str, ctx: TrialContext) -> str:
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()
            return RIGHT

        # A real 20 ms wait, as above.
        await run_eval(single_case_eval(subject), trial_timeout_ms=20)
        await asyncio.wait_for(cancelled.wait(), timeout=5)

    @asynctest
    async def test_a_trial_gets_two_minutes_by_default(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # The test reads the limit that the trial asks for. It does not wait for 2 minutes.
        limits: list[float | None] = []
        real_wait = asyncio.wait

        async def spy(
            fs: Any, *, timeout: float | None = None, return_when: str = "ALL_COMPLETED"
        ) -> Any:
            limits.append(timeout)
            return await real_wait(fs, timeout=timeout, return_when=return_when)

        monkeypatch.setattr(asyncio, "wait", spy)

        async def subject(_: str, ctx: TrialContext) -> str:
            return RIGHT

        await run_eval(single_case_eval(subject))
        assert 120.0 in limits
        limits.clear()
        await run_eval(single_case_eval(subject), trial_timeout_ms=3_000)
        assert 3.0 in limits

    @asynctest
    async def test_drops_what_a_timed_out_subject_records_after_its_trial_ended(self) -> None:
        reporter = MemoryReporter()
        late = asyncio.Event()

        async def subject(_: str, ctx: TrialContext) -> str:
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.Event().wait()  # A subject that ignores the cancellation goes on.
            ctx.attach("late", "response")
            ctx.add_usage(input_tokens=5)
            ctx.metric("late", 1)
            ctx.trace_id = "late-trace"
            late.set()
            return RIGHT

        # A real 10 ms wait: the trial must time out before the subject records anything.
        result = await run_eval(
            single_case_eval(subject), trial_timeout_ms=10, reporters=[reporter]
        )
        await late.wait()
        assert reporter.events[-1]["type"] == "RunCompleted"
        assert "Attachment" not in reporter.types()
        trial = result.cases[0].trials[0]
        assert trial.outcome == "error"
        assert (trial.attachments, trial.usage, trial.metrics) == ((), None, None)


class TestCancellation:
    @asynctest
    async def test_cancelling_the_run_cancels_the_subject_and_still_finishes_the_run(self) -> None:
        entered = asyncio.Event()
        cancelled = asyncio.Event()
        closed: list[str] = []
        reporter = MemoryReporter()

        class Closing(MemoryReporter):
            def close(self) -> None:
                closed.append("closed")

        async def subject(_: str, ctx: TrialContext) -> str:
            entered.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                raise
            return RIGHT

        running = asyncio.ensure_future(
            run_eval(single_case_eval(subject), reporters=[reporter, Closing()])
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
    async def test_cancelling_one_case_cancels_its_subject_and_records_nothing_for_it(self) -> None:
        entered = asyncio.Event()
        cancelled = asyncio.Event()

        async def subject(_: str, ctx: TrialContext) -> str:
            entered.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                raise
            return RIGHT

        definition = single_case_eval(subject)
        run = await start_run(definition)
        running = asyncio.ensure_future(run.run_case(definition.dataset.cases[0]))
        await entered.wait()
        running.cancel()
        with pytest.raises(asyncio.CancelledError):
            await running
        assert cancelled.is_set()
        result = await run.finish()
        assert result.cases == ()
        assert result.summary.stopped_by is None

    @asynctest
    async def test_a_subject_that_cancels_itself_ends_its_trial_in_error(self) -> None:
        async def subject(_: str, ctx: TrialContext) -> str:
            raise asyncio.CancelledError

        result = await run_eval(single_case_eval(subject))
        assert result.cases[0].outcome == "error"
        assert (result.cases[0].reason or "").startswith("CancelledError: ")


class TestConcurrency:
    @asynctest
    async def test_runs_up_to_concurrency_cases_at_a_time(self) -> None:
        running = peak = 0
        gate = asyncio.Event()

        async def subject(_: str, ctx: TrialContext) -> str:
            nonlocal running, peak
            running += 1
            peak = max(peak, running)
            if running == 2:
                gate.set()
            await gate.wait()
            running -= 1
            return RIGHT

        definition, _ = scripted_eval({name: ["pass"] for name in "abcde"}, subject=subject)
        await run_eval(definition, concurrency=2)
        assert peak == 2

    @asynctest
    async def test_runs_every_case_at_once_for_an_infinite_concurrency(self) -> None:
        running = peak = 0
        gate = asyncio.Event()

        async def subject(_: str, ctx: TrialContext) -> str:
            nonlocal running, peak
            running += 1
            peak = max(peak, running)
            if running == 5:
                gate.set()
            await gate.wait()
            return RIGHT

        definition, _ = scripted_eval({name: ["pass"] for name in "abcde"}, subject=subject)
        await run_eval(definition, concurrency=math.inf)
        assert peak == 5

    @asynctest
    async def test_keeps_the_dataset_order_in_the_results(self) -> None:
        async def subject(case_id: str, ctx: TrialContext) -> str:
            # The first case ends last.
            await asyncio.sleep(0.01 if case_id == "a" else 0)
            return RIGHT

        definition, _ = scripted_eval({name: ["pass"] for name in "abc"}, subject=subject)
        result = await run_eval(definition, concurrency=3)
        assert [c.case_id for c in result.cases] == ["a", "b", "c"]


class TestValidation:
    @pytest.mark.parametrize(
        ("overrides", "message"),
        [
            ({"name": ""}, 'name must be a non-empty string, got ""'),
            ({"name": 3}, "name must be a non-empty string, got 3"),
            ({"scorers": []}, 'eval "single" needs at least one scorer'),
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
                {"checks": [rate("").at_least(1)]},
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
        async def subject(_: str, ctx: TrialContext) -> str:
            return RIGHT

        reporter = MemoryReporter()
        definition = single_case_eval(subject, **overrides)
        with pytest.raises(TypeError, match=re.escape(message)):
            await run_eval(definition, reporters=[reporter])
        assert reporter.events == []

    @pytest.mark.parametrize(
        ("options", "message"),
        [
            ({"partial_checks": "fial"}, "partial_checks must be 'skip' or 'fail', got \"fial\""),
            ({"partial_checks": 1}, "partial_checks must be 'skip' or 'fail', got 1"),
            ({"partial_checks": None}, "partial_checks must be 'skip' or 'fail', got null"),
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
            (TrialPolicy(attempts=0), "policy.attempts must be an integer >= 1, got 0"),
            (TrialPolicy(attempts="3"), 'policy.attempts must be an integer >= 1, got "3"'),  # type: ignore[arg-type]
            (TrialPolicy(attempts=2.0), "policy.attempts must be an integer >= 1, got 2"),  # type: ignore[arg-type]
            (TrialPolicy(attempts=True), "policy.attempts must be an integer >= 1, got true"),
            (TrialPolicy(error_retries=-1), "policy.error_retries must be an integer >= 0, got -1"),
            (
                TrialPolicy(attempts=3, verdict=AtLeast(4)),
                "policy.verdict needs 4 passes, but there are 3 attempts",
            ),
            (
                TrialPolicy(attempts=3, verdict=AtLeast(0)),
                "policy.verdict needs 0 passes, but there are 3 attempts",
            ),
            (
                TrialPolicy(attempts=3, verdict="mostly"),  # type: ignore[arg-type]
                "policy.verdict must be 'all', 'majority' or AtLeast(n), got \"mostly\"",
            ),
            (
                TrialPolicy(attempts=3, verdict=AtLeast("2")),  # type: ignore[arg-type]
                "policy.verdict must be 'all', 'majority' or AtLeast(n), got AtLeast(n='2')",
            ),
        ],
    )
    @asynctest
    async def test_rejects_a_policy_that_is_not_valid(
        self, policy: TrialPolicy, message: str
    ) -> None:
        definition, _ = scripted_eval({"a": ["pass"]}, policy=policy)
        with pytest.raises(ValueError, match=re.escape(message)):
            await run_eval(definition)

    @asynctest
    async def test_an_eval_without_a_policy_gets_the_default_one(self) -> None:
        reporter = MemoryReporter()
        definition, _ = scripted_eval({"a": ["pass"]}, policy=None)
        await run_eval(definition, reporters=[reporter])
        assert reporter.events[0]["policy"] == {
            "attempts": 1,
            "verdict": "all",
            "earlyStop": True,
            "errorRetries": 0,
        }

    @asynctest
    async def test_records_the_policy_with_every_field(self) -> None:
        reporter = MemoryReporter()
        policy = TrialPolicy(attempts=3, verdict=AtLeast(2), early_stop=False, error_retries=1)
        definition, _ = scripted_eval({"a": ["pass"]}, policy=policy)
        await run_eval(definition, reporters=[reporter])
        assert reporter.events[0]["policy"] == {
            "attempts": 3,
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


class TestStartRun:
    @asynctest
    async def test_runs_each_case_once_and_finishes_once(self) -> None:
        definition, _ = scripted_eval({"a": ["pass"]})
        run = await start_run(definition)
        first = definition.dataset.cases[0]
        await run.run_case(first)
        with pytest.raises(RuntimeError, match="already ran"):
            await run.run_case(first)
        one, two = await asyncio.gather(run.finish(), run.finish())
        assert one is two
        with pytest.raises(RuntimeError, match="is finished"):
            await run.run_case(first)

    @asynctest
    async def test_starts_no_new_trial_after_finish(self) -> None:
        entered = asyncio.Event()
        release = asyncio.Event()
        calls = 0

        async def subject(_: str, ctx: TrialContext) -> str:
            nonlocal calls
            calls += 1
            entered.set()
            await release.wait()
            return RIGHT

        definition = single_case_eval(subject, policy=TrialPolicy(attempts=5, early_stop=False))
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

        async def subject(_: str, ctx: TrialContext) -> str:
            entered.set()
            await release.wait()
            return RIGHT

        reporter = MemoryReporter()
        definition = single_case_eval(subject)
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


class TestScorersOfOneTrial:
    @asynctest
    async def test_run_at_the_same_time_and_stop_when_one_of_them_raises(self) -> None:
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
                return ScoreValue(1.0, True)

        class Throws:
            name = "throws"
            version = "1"

            def score(self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
                raise RuntimeError("case has no expected value")

        async def subject(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(single_case_eval(subject, scorers=[Stuck(), Throws()]))
        assert (result.cases[0].outcome, result.cases[0].reason) == (
            "error",
            "RuntimeError: case has no expected value",
        )
        await asyncio.wait_for(cancelled.wait(), timeout=5)

    @asynctest
    async def test_a_scorer_that_skips_ends_the_case_in_skip(self) -> None:
        class Skipping:
            name = "skipping"
            version = "1"

            def score(self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
                ctx.skip("no reference answer")

        async def subject(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(single_case_eval(subject, scorers=[Skipping(), equals]))
        assert (result.cases[0].outcome, result.cases[0].reason) == ("skip", "no reference answer")

    @asynctest
    async def test_a_case_passes_only_when_every_scorer_passes(self) -> None:
        async def subject(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(
            single_case_eval(subject, scorers=[equals, named_scorer("also")]),
            reporters=[MemoryReporter()],
        )
        assert result.cases[0].outcome == "pass"
        assert [s.name for s in result.cases[0].trials[0].scores] == ["equals", "also"]


class TestEvents:
    @asynctest
    async def test_emits_schema_valid_events_in_order(self) -> None:
        reporter = MemoryReporter()
        policy = TrialPolicy(attempts=2, verdict=AtLeast(1))
        definition, _ = scripted_eval({"a": ["fail", "pass"]}, policy=policy)
        await run_eval(definition, reporters=[reporter], labels={"commit": "abc"})
        assert reporter.types() == [
            "RunStarted",
            "CaseStarted",
            "TrialStarted",
            "TrialCompleted",
            "TrialStarted",
            "TrialCompleted",
            "CaseCompleted",
            "RunCompleted",
        ]
        assert len({event["runId"] for event in reporter.events}) == 1
        assert reporter.events[0]["labels"] == {"commit": "abc"}
        assert reporter.events[0]["library"] == {"name": "trialkit-core", "version": "0.0.0"}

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
        inner = definition.subject

        async def subject(case_id: str, ctx: TrialContext) -> str:
            ctx.attach("nothing", None)
            ctx.add_usage(input_tokens=3.4, output_tokens=1)
            ctx.metric("latencyMs", 1.5)
            ctx.trace_id = "trace"
            output = inner(case_id, ctx)
            assert not isinstance(output, str)
            return await output

        await run_eval(
            replace(definition, dataset=Dataset(id="all-kinds", cases=cases), subject=subject),
            reporters=[reporter],
        )
        assert sorted(set(reporter.types())) == sorted(
            [
                "Attachment",
                "CaseCompleted",
                "CaseStarted",
                "CheckCompleted",
                "RunCompleted",
                "RunStarted",
                "TrialCompleted",
                "TrialStarted",
            ]
        )
        attachment = next(e for e in reporter.events if e["type"] == "Attachment")
        assert attachment["value"] is None

    @asynctest
    async def test_a_trial_that_errors_has_the_error_and_no_scores_in_its_event(self) -> None:
        async def subject(_: str, ctx: TrialContext) -> str:
            raise ValueError("bad input") from KeyError("key")

        reporter = MemoryReporter()
        await run_eval(single_case_eval(subject), reporters=[reporter])
        trial = next(e for e in reporter.events if e["type"] == "TrialCompleted")
        assert trial["outcome"] == "error"
        assert trial["scores"] == []
        assert trial["error"]["name"] == "ValueError"
        assert trial["error"]["message"] == "bad input"
        assert trial["error"]["cause"]["name"] == "KeyError"
        assert "ValueError: bad input" in trial["error"]["stack"]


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

        def bad_filter(case: EvalCase[Any, Any]) -> bool:
            if case.id == "b":
                raise RuntimeError("bad filter")
            return True

        with pytest.raises(RuntimeError, match="bad filter"):
            await run_eval(definition, filter=bad_filter, concurrency=2, reporters=[reporter])
        assert reporter.types()[-1] == "RunCompleted"
        assert "d" not in calls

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
        async def subject(_: str, ctx: TrialContext) -> str:
            raise TypeError("fetch failed") from OSError("ECONNREFUSED")

        error = (await run_eval(single_case_eval(subject))).cases[0].trials[0].error
        assert error is not None
        assert (error.name, error.message) == ("TypeError", "fetch failed")
        assert error.cause is not None
        assert (error.cause.name, error.cause.message) == ("OSError", "ECONNREFUSED")
        assert error.stack is not None
        assert "Traceback (most recent call last)" in error.stack

    @asynctest
    async def test_ends_in_error_and_does_not_crash_for_an_error_that_raises_on_access(
        self,
    ) -> None:
        class Hostile(Exception):
            def __str__(self) -> str:
                raise RuntimeError("str is hostile")

        async def subject(_: str, ctx: TrialContext) -> str:
            raise Hostile

        result = await run_eval(single_case_eval(subject))
        assert result.cases[0].outcome == "error"
        assert (result.cases[0].reason or "").startswith("Hostile: ")

    @asynctest
    async def test_records_an_infrastructure_error_like_any_other_error(self) -> None:
        async def subject(_: str, ctx: TrialContext) -> str:
            raise InfrastructureError("judge returned 503")

        result = await run_eval(single_case_eval(subject))
        assert result.cases[0].outcome == "error"
        assert result.cases[0].reason == "InfrastructureError: judge returned 503"

    @asynctest
    async def test_a_subject_that_raises_a_base_exception_other_than_a_stop_ends_in_error(
        self,
    ) -> None:
        class Outcome(BaseException):
            """Like the exceptions of pytest, which are not `Exception`."""

        async def subject(_: str, ctx: TrialContext) -> str:
            raise Outcome("failed outside")

        result = await run_eval(single_case_eval(subject))
        assert result.cases[0].outcome == "error"
        assert result.cases[0].reason == "Outcome: failed outside"
