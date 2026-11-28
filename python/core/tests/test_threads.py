"""Tests of the worker threads: a plain (not `async`) task, scorer and set check run in one.

A call that blocks must not stop the time limit of its trial, the other cases, `Ctrl+C` or the
events of the run. The threads wait for events that the tests set, with a safety limit of `WAIT`
seconds so that a run that is wrong fails and does not hang. A test that waits for a real timer says
so.
"""

from __future__ import annotations

import asyncio
import contextvars
import subprocess
import sys
import textwrap
import threading
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from typing import Any

import pytest

from python.core.tests.support import (
    MemoryReporter,
    asynctest,
    events_of_the_task,
    loop_problems,
    made_by_the_task,
    scripted_eval,
    single_case_eval,
)
from trialkit.core import (
    CaseResult,
    Dataset,
    EvalCase,
    EvalDefinition,
    Event,
    ScoreValue,
    TokenUsage,
    TrialContext,
    rate,
    run_eval,
    scorer,
)
from trialkit.core._events import EventBus

RIGHT = "right"
# Scheduling allowance for an event the test sets. Not a bound on speed.
WAIT = 120


def assert_blocked_call_times_out(kind: str) -> None:
    code = textwrap.dedent(
        """
        import asyncio
        import sys
        import threading
        from python.core.tests.support import single_case_eval
        from trialkit.core import ScoreValue, run_eval
        from trialkit.core import _trial

        async def main():
            entered = asyncio.Event()
            release = threading.Event()
            loop = asyncio.get_running_loop()

            class TrialAsyncio:
                def __getattr__(self, name):
                    return getattr(asyncio, name)

                async def wait(self, tasks, *, timeout=None, return_when=asyncio.ALL_COMPLETED):
                    if timeout is not None:
                        # A real timer runs only after the worker entered, or the task failed.
                        ready = asyncio.create_task(entered.wait())
                        try:
                            await asyncio.wait({ready, *tasks}, return_when=asyncio.FIRST_COMPLETED)
                        finally:
                            ready.cancel()
                            await asyncio.gather(ready, return_exceptions=True)
                    return await asyncio.wait(tasks, timeout=timeout, return_when=return_when)

            _trial.asyncio = TrialAsyncio()

            def block():
                loop.call_soon_threadsafe(entered.set)
                release.wait()

            def task(value, ctx):
                block()
                return value

            class Scorer:
                name = 'blocks'
                version = '1'
                def score(self, case, output, ctx):
                    block()
                    return ScoreValue(1.0, passed=True)

            async def async_task(value, ctx):
                return value

            definition = (single_case_eval(task) if sys.argv[1] == 'task'
                          else single_case_eval(async_task, scorers=[Scorer()]))
            try:
                result = await run_eval(definition, trial_timeout_ms=200)
                assert entered.is_set() and not release.is_set()
                assert result.cases[0].outcome == 'error'
                assert result.cases[0].reason == 'TimeoutError: trial timed out after 200 ms'
            finally:
                release.set()
            print('finished')

        asyncio.run(main())
        """
    )
    # A broken synchronous call blocks the event loop, so a separate process must guard it.
    result = subprocess.run(
        [sys.executable, "-c", code, kind],
        capture_output=True,
        text=True,
        timeout=240,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "finished"


@contextmanager
def frequent_thread_switches() -> Iterator[None]:
    """Makes Python switch between threads very often, so that a missing lock shows itself."""
    before = sys.getswitchinterval()
    sys.setswitchinterval(1e-6)
    try:
        yield
    finally:
        sys.setswitchinterval(before)


class TestAPlainTask:
    def test_ends_a_trial_that_blocks_in_error_at_its_time_limit(self) -> None:
        assert_blocked_call_times_out("task")

    @asynctest
    async def test_runs_the_plain_tasks_of_cases_at_the_same_time(self) -> None:
        # All four tasks must be inside the barrier together. A task that blocks the loop
        # would keep the others from starting, and the barrier would break.
        barrier = threading.Barrier(4, timeout=WAIT)

        def meets(_: str, ctx: TrialContext) -> str:
            barrier.wait()
            return RIGHT

        definition, _ = scripted_eval({name: ["pass"] for name in "abcd"}, task=meets)

        result = await run_eval(definition, concurrency=4)

        assert [case.outcome for case in result.cases] == ["pass"] * 4

    @asynctest
    async def test_a_cancelled_run_ends_although_a_task_blocks(self) -> None:
        entered, release = threading.Event(), threading.Event()
        reporter = MemoryReporter()

        def blocks(_: str, ctx: TrialContext) -> str:
            entered.set()
            assert release.wait(WAIT)
            return RIGHT

        running = asyncio.ensure_future(run_eval(single_case_eval(blocks), reporters=[reporter]))
        assert await asyncio.to_thread(entered.wait, WAIT)

        try:
            running.cancel()
            with pytest.raises(asyncio.CancelledError):
                await running
        finally:
            release.set()

        completed = reporter.events[-1]
        assert completed["type"] == "RunCompleted"
        assert completed["summary"]["stoppedBy"] == "signal"

    @asynctest
    async def test_runs_a_plain_function_in_a_daemon_thread_and_a_coroutine_function_on_the_loop(
        self,
    ) -> None:
        seen: dict[str, tuple[int, bool]] = {}

        def plain(_: str, ctx: TrialContext) -> str:
            seen["plain"] = (threading.get_ident(), threading.current_thread().daemon)
            return RIGHT

        async def coroutine(_: str, ctx: TrialContext) -> str:
            seen["coroutine"] = (threading.get_ident(), threading.current_thread().daemon)
            return RIGHT

        await run_eval(single_case_eval(plain))
        await run_eval(single_case_eval(coroutine))

        loop_thread = threading.get_ident()
        assert seen["coroutine"][0] == loop_thread
        assert seen["plain"][0] != loop_thread
        assert seen["plain"][1] is True

    @asynctest
    async def test_drops_what_a_plain_task_records_after_its_trial_timed_out(self) -> None:
        reporter = MemoryReporter()
        timed_out, recorded = threading.Event(), threading.Event()

        def late(_: str, ctx: TrialContext) -> str:
            assert timed_out.wait(WAIT)
            ctx.attach("late", "response")
            ctx.add_usage(input_tokens=5)
            ctx.metric("late", 1)
            ctx.trace_id = "late-trace"
            recorded.set()
            return RIGHT

        # A real 50 ms limit: the trial must time out while the task waits.
        result = await run_eval(single_case_eval(late), trial_timeout_ms=50, reporters=[reporter])
        timed_out.set()
        assert await asyncio.to_thread(recorded.wait, WAIT)

        assert reporter.events[-1]["type"] == "RunCompleted"
        assert "AttachmentAdded" not in reporter.types()
        trial = result.cases[0].trials[0]
        assert trial.outcome == "error"
        assert (trial.attachments, trial.usage, trial.metrics, trial.trace_id) == (
            (),
            None,
            None,
            None,
        )


class TestAPlainScorerAndSetCheck:
    def test_ends_a_trial_in_error_at_its_time_limit_when_a_scorer_blocks(self) -> None:
        assert_blocked_call_times_out("scorer")

    @asynctest
    async def test_runs_the_plain_scorers_of_a_trial_at_the_same_time(self) -> None:
        barrier = threading.Barrier(2, timeout=WAIT)

        class Meets:
            version = "1"

            def __init__(self, name: str) -> None:
                self.name = name

            def score(self, case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
                barrier.wait()
                return ScoreValue(1.0, passed=True)

        async def task(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(single_case_eval(task, scorers=[Meets("one"), Meets("two")]))

        assert result.cases[0].outcome == "pass"

    @asynctest
    async def test_runs_the_evaluate_of_a_set_check_in_a_worker_thread(self) -> None:
        loop = asyncio.get_running_loop()
        gate = threading.Event()

        class Waits:
            name = "waits"

            def evaluate(self, results: Sequence[CaseResult]) -> ScoreValue:
                # The loop sets the gate when it gets its turn. It gets it only when `evaluate` does
                # not run on the loop thread.
                loop.call_soon_threadsafe(gate.set)
                return ScoreValue(1, gate.wait(WAIT), "the loop went on while evaluate waited")

        definition, _ = scripted_eval({"a": ["pass"]}, checks=[Waits()])

        result = await run_eval(definition)

        assert result.checks[0].outcome == "pass"

    @asynctest
    async def test_runs_the_where_of_a_check_in_a_worker_thread_too(self) -> None:
        loop_thread = threading.get_ident()
        seen: list[int] = []

        def where(case: Any) -> bool:
            seen.append(threading.get_ident())
            return True

        definition, _ = scripted_eval({"a": ["pass"]}, checks=[rate("x", where=where).at_least(1)])

        result = await run_eval(definition)

        assert result.checks[0].outcome == "pass"
        assert seen
        assert loop_thread not in seen


class TestTheContextFromThreads:
    @asynctest
    async def test_lets_a_plain_task_attach_when_a_reporter_is_attached(self) -> None:
        reporter = MemoryReporter()

        def attaches(_: str, ctx: TrialContext) -> str:
            ctx.attach("request", {"prompt": "p"})
            ctx.attach("reply", "ok")
            return RIGHT

        result = await run_eval(single_case_eval(attaches), reporters=[reporter])

        assert result.reporter_errors == ()
        assert result.cases[0].outcome == "pass"
        assert reporter.types() == [
            "RunStarted",
            "CaseStarted",
            "TrialStarted",
            "AttachmentAdded",
            "AttachmentAdded",
            "AttachmentAdded",  # the `run` attachment of the task call
            "TrialCompleted",
            "CaseCompleted",
            "RunCompleted",
        ]

    @asynctest
    async def test_lets_a_coroutine_task_call_ctx_from_asyncio_to_thread(self) -> None:
        # The usual way to call a blocking function from `async` code. It failed with `RuntimeError:
        # There is no current event loop` as soon as a reporter was attached.
        reporter = MemoryReporter()

        async def task(_: str, ctx: TrialContext) -> str:
            await asyncio.to_thread(ctx.attach, "from-thread", [1, 2])
            await asyncio.to_thread(ctx.add_usage, 3, 4)
            return RIGHT

        result = await run_eval(single_case_eval(task), reporters=[reporter])

        assert result.reporter_errors == ()
        assert result.cases[0].trials[0].usage == TokenUsage(3, 4)
        attachments = [
            e for e in events_of_the_task(reporter.events) if e["type"] == "AttachmentAdded"
        ]
        assert [(a["name"], a["value"]) for a in attachments] == [("from-thread", [1, 2])]

    @asynctest
    async def test_keeps_the_order_of_the_events_that_threads_and_the_loop_emit(self) -> None:
        reporter = MemoryReporter()

        def attaches(_: str, ctx: TrialContext) -> str:
            for number in range(30):
                ctx.attach(f"a{number}", number)
            return RIGHT

        await run_eval(single_case_eval(attaches), reporters=[reporter])

        types = reporter.types()
        first = types.index("AttachmentAdded")
        assert types[first : first + 30] == ["AttachmentAdded"] * 30
        assert types[first - 1] == "TrialStarted"
        # The `run` attachment follows the ones of the task, and the trial ends after it.
        assert types[first + 30 : first + 32] == ["AttachmentAdded", "TrialCompleted"]
        names = [e["name"] for e in reporter.events if e["type"] == "AttachmentAdded"]
        assert names == [*(f"a{number}" for number in range(30)), "run"]

    @asynctest
    async def test_adds_up_what_several_threads_of_one_trial_record(self) -> None:
        def task(_: str, ctx: TrialContext) -> str:
            def record() -> None:
                for _ in range(500):
                    ctx.add_usage(input_tokens=1, output_tokens=2)
                    ctx.metric("last", 1)
                ctx.attach("done", value=True)

            threads = [threading.Thread(target=record) for _ in range(8)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()
            return RIGHT

        with frequent_thread_switches():
            result = await run_eval(single_case_eval(task))

        trial = result.cases[0].trials[0]
        assert trial.usage == TokenUsage(4000, 8000)
        assert len(made_by_the_task(trial.attachments)) == 8
        assert trial.metrics == {"last": 1}


class _Collecting:
    """A reporter that keeps the type of each event, and the thread that got it."""

    def __init__(self) -> None:
        self.seen: list[tuple[str, int]] = []

    async def on_event(self, event: Event) -> None:
        self.seen.append((event["type"], threading.get_ident()))


class TestTheEventBusFromThreads:
    @asynctest
    async def test_delivers_an_event_from_another_thread_on_the_loop_in_the_order_of_emit(
        self,
    ) -> None:
        reporter = _Collecting()
        bus = EventBus("run", [reporter])

        bus.emit({"type": "CaseStarted", "caseId": "a", "tags": []})
        await asyncio.to_thread(bus.emit, {"type": "TrialStarted", "caseId": "a", "trial": 1})
        bus.emit({"type": "CaseCompleted", "caseId": "a", "outcome": "pass"})
        await bus.close()

        assert reporter.seen == [
            ("CaseStarted", threading.get_ident()),
            ("TrialStarted", threading.get_ident()),
            ("CaseCompleted", threading.get_ident()),
        ]

    @asynctest
    async def test_drops_every_event_after_run_completed_also_from_a_thread(self) -> None:
        reporter = _Collecting()
        bus = EventBus("run", [reporter])

        bus.emit({"type": "CaseStarted", "caseId": "a", "tags": []})
        bus.emit({"type": "RunCompleted", "summary": {}})
        await asyncio.to_thread(bus.emit, {"type": "CaseStarted", "caseId": "b", "tags": []})
        bus.emit({"type": "CaseStarted", "caseId": "c", "tags": []})
        await bus.close()

        assert [kind for kind, _ in reporter.seen] == ["CaseStarted", "RunCompleted"]

    @asynctest
    async def test_delivers_an_event_that_a_thread_emitted_before_close(self) -> None:
        reporter = _Collecting()
        bus = EventBus("run", [reporter])
        emitted = threading.Event()

        def emit_and_wait() -> None:
            bus.emit({"type": "CaseStarted", "caseId": "a", "tags": []})
            emitted.set()

        thread = threading.Thread(target=emit_and_wait)
        thread.start()
        assert await asyncio.to_thread(emitted.wait, WAIT)
        await bus.close()
        thread.join()

        assert [kind for kind, _ in reporter.seen] == ["CaseStarted"]

    def test_does_not_raise_in_a_thread_for_an_event_after_the_loop_closed(self) -> None:
        async def make() -> EventBus:
            return EventBus("run", [])

        bus = asyncio.run(make())
        failures: list[BaseException] = []

        def emit() -> None:
            try:
                bus.emit({"type": "CaseStarted", "caseId": "late", "tags": []})
            except BaseException as error:
                failures.append(error)

        thread = threading.Thread(target=emit)
        thread.start()
        thread.join(WAIT)

        assert failures == []
        # The loop thread has no running loop either: the same call, the same outcome.
        bus.emit({"type": "CaseStarted", "caseId": "late", "tags": []})


class TestAThreadThatNeverEnds:
    def test_does_not_keep_the_process_alive(self) -> None:
        code = textwrap.dedent(
            """
            import asyncio
            import threading

            from trialkit.core import (
                Dataset, EvalCase, EvalDefinition, ScoreValue, run_eval, scorer,
            )


            @scorer(name="always", version="1")
            def always(case, output, ctx):
                return ScoreValue(1.0, True)


            def hangs(text, ctx):
                threading.Event().wait()  # For ever, as a call that never gets its answer.


            definition = EvalDefinition(
                name="hang",
                dataset=Dataset(id="hang", cases=[EvalCase(id="only", input="x")]),
                task=hangs,
                scorers=[always],
            )
            result = asyncio.run(run_eval(definition, trial_timeout_ms=100))
            print(result.cases[0].outcome)
            """
        )

        # A real 100 ms limit, in a process of its own: the process must end while a thread blocks.
        completed = subprocess.run(
            [sys.executable, "-c", code], capture_output=True, text=True, timeout=60, check=False
        )

        assert completed.returncode == 0, completed.stderr
        assert completed.stdout.strip() == "error"


class TestAsyncioToThread:
    def test_runner_close_waits_for_default_executor_work_that_outlives_a_trial(self) -> None:
        entered = threading.Event()
        release = threading.Event()
        shutdown_started = threading.Event()
        completed = threading.Event()
        failures: list[BaseException] = []
        outcomes: list[tuple[str, str | None]] = []

        class NotifyingLoop(asyncio.SelectorEventLoop):
            async def shutdown_default_executor(self, timeout: float | None = None) -> None:
                shutdown_started.set()
                if sys.version_info >= (3, 12):
                    await super().shutdown_default_executor(timeout)
                else:
                    await super().shutdown_default_executor()

        def blocks() -> str:
            entered.set()
            assert release.wait(WAIT)
            return RIGHT

        async def task(_: str, ctx: TrialContext) -> str:
            return await asyncio.to_thread(blocks)

        def execute() -> None:
            try:
                with asyncio.Runner(loop_factory=NotifyingLoop) as runner:
                    result = runner.run(run_eval(single_case_eval(task), trial_timeout_ms=200))
                    case = result.cases[0]
                    outcomes.append((case.outcome, case.reason))
            except BaseException as error:
                failures.append(error)
            finally:
                completed.set()

        thread = threading.Thread(target=execute, daemon=True)
        thread.start()
        try:
            # These safety waits turn a broken shutdown into a failed test. They do not measure
            # duration: the 200 ms trial timer is the behavior under test.
            assert entered.wait(WAIT)
            assert shutdown_started.wait(WAIT)
            assert not completed.is_set()
        finally:
            release.set()
        assert completed.wait(WAIT)
        assert failures == []
        assert outcomes == [("error", "TimeoutError: trial timed out after 200 ms")]


class TestAPlainFunctionThatReturnsACoroutine:
    @asynctest
    async def test_awaits_the_coroutine_on_the_loop(self) -> None:
        seen: dict[str, int] = {}

        async def answer() -> str:
            seen["thread"] = threading.get_ident()
            return RIGHT

        def plain(_: str, ctx: TrialContext) -> Any:
            return answer()

        result = await run_eval(single_case_eval(plain))

        assert result.cases[0].outcome == "pass"
        assert seen["thread"] == threading.get_ident()


class TestCancelledUserWork:
    @pytest.mark.parametrize("cleanup", ["nested", "raises", "context"])
    @asynctest
    async def test_cleanup_does_not_end_the_run(self, cleanup: str) -> None:
        problems = loop_problems()

        class Resource:
            async def __aenter__(self) -> Resource:
                return self

            async def __aexit__(self, *args: object) -> None:
                await asyncio.Event().wait()

        variable: contextvars.ContextVar[str] = contextvars.ContextVar("cleanup")
        reset: list[bool] = []
        reset_done = asyncio.Event()

        async def task(text: str, ctx: TrialContext) -> str:
            if text == "timeout":
                if cleanup == "nested":
                    async with Resource(), Resource():
                        await asyncio.Event().wait()
                elif cleanup == "raises":
                    try:
                        await asyncio.Event().wait()
                    finally:
                        try:
                            await asyncio.Event().wait()
                        except GeneratorExit:
                            raise ConnectionResetError("cleanup failed") from None
                else:
                    token = variable.set("trial")
                    try:
                        await asyncio.Event().wait()
                    finally:
                        try:
                            await asyncio.Event().wait()
                        finally:
                            variable.reset(token)
                            reset.append(True)
                            reset_done.set()
            return text

        @scorer(name="always", version="1")
        async def always(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
            return ScoreValue(1.0, passed=True)

        definition = EvalDefinition(
            name="cleanup",
            dataset=Dataset(
                id="cleanup",
                cases=[EvalCase(id=value, input=value) for value in ("timeout", "a", "b")],
            ),
            task=task,
            scorers=[always],
        )
        # This exercises the real trial timer and the cancellation it triggers.
        result = await run_eval(definition, trial_timeout_ms=100)

        assert [case.outcome for case in result.cases] == ["error", "pass", "pass"]
        error = result.cases[0].trials[0].error
        assert error is not None
        assert error.name == "TimeoutError"
        assert result.summary.stopped_by is None
        if cleanup == "context" and sys.version_info >= (3, 12):
            # A real cancellation grace lets cooperative cleanup run before the forced close.
            await asyncio.wait_for(reset_done.wait(), timeout=WAIT)
            assert reset == [True]
        await asyncio.sleep(0)
        assert problems == []

    @pytest.mark.parametrize("form", ["definition", "definition-sibling", "test-score", "test-run"])
    def test_cancellation_ignoring_children_do_not_hold_process_open(self, form: str) -> None:
        code = textwrap.dedent(
            """
            import asyncio
            import sys
            from trialkit.core import (
                Dataset, EvalCase, EvalDefinition, InfrastructureError, run_eval, scorer,
            )
            from trialkit.core.adapter import CaseMarks, create_eval_suite, eval_settings

            async def stubborn(*args):
                while True:
                    try:
                        await asyncio.Event().wait()
                    except asyncio.CancelledError:
                        continue

            judge = scorer(name="stubborn", version="1")(stubborn)

            @scorer(name="skip", version="1")
            async def skip(case, output, ctx):
                ctx.skip("no data")

            async def main():
                if sys.argv[1].startswith("definition"):
                    scorers = [judge, skip] if sys.argv[1] == "definition-sibling" else [judge]
                    definition = EvalDefinition(
                        name="demo",
                        dataset=Dataset(id="demo", cases=[EvalCase(id="a", input="x")]),
                        task=lambda value: value, scorers=scorers,
                    )
                    result = await run_eval(definition, trial_timeout_ms=100)
                    expected = "skip" if sys.argv[1] == "definition-sibling" else "error"
                    assert result.cases[0].outcome == expected
                else:
                    task = stubborn if sys.argv[1] == "test-run" else lambda value: value
                    settings = eval_settings("demo", task=task, trial_timeout_ms=100)
                    suite = create_eval_suite(settings, [("a", CaseMarks())])
                    async def body(ctx):
                        if sys.argv[1] == "test-run":
                            await asyncio.create_task(ctx.run("x"))
                        else:
                            await ctx.score(judge, "x")
                    try:
                        await suite.cases[0].run(body)
                    except InfrastructureError as error:
                        assert "TimeoutError" in str(error)
                    else:
                        raise AssertionError("timed-out trial passed")
                    await suite.close()
                print("finished")

            asyncio.run(main())
            """
        )
        # The trial uses a real timer; the subprocess limit protects against a shutdown hang.
        completed = subprocess.run(
            [sys.executable, "-c", code, form],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )

        assert completed.returncode == 0, completed.stderr
        assert completed.stdout.strip() == "finished"


@pytest.mark.parametrize("source", ["trial", "reporter"])
def test_traceback_file_lookup_does_not_block_other_trials(source: str) -> None:
    code = textwrap.dedent(
        """
        import asyncio
        import linecache
        import sys
        import threading
        from trialkit.core import Dataset, EvalCase, EvalDefinition, ScoreValue, run_eval, scorer

        entered = threading.Event()
        release = threading.Event()
        original = linecache.checkcache

        def blocked_lookup(filename=None):
            if not entered.is_set():
                entered.set()
                release.wait()
            return original(filename)

        linecache.checkcache = blocked_lookup

        async def task(text):
            if text == "error":
                raise ConnectionError("offline")
            while not entered.is_set():
                await asyncio.sleep(0)
            release.set()
            return text

        @scorer(name="pass", version="1")
        async def passing(case, output, ctx):
            return ScoreValue(1, passed=True)

        class BrokenReporter:
            async def on_event(self, event):
                if event["type"] == "CaseStarted":
                    raise ConnectionError("reporter offline")

        cases = [EvalCase(id="pass", input="pass")]
        if sys.argv[1] == "trial":
            cases.insert(0, EvalCase(id="error", input="error"))
        reporters = [BrokenReporter()] if sys.argv[1] == "reporter" else []

        definition = EvalDefinition(
            name="traceback", dataset=Dataset(cases=cases), task=task, scorers=[passing],
        )
        result = asyncio.run(run_eval(definition, reporters=reporters, concurrency=2))
        expected = ["error", "pass"] if sys.argv[1] == "trial" else ["pass"]
        assert [case.outcome for case in result.cases] == expected
        assert len(result.reporter_errors) == (1 if reporters else 0)
        print("finished")
        """
    )
    # The limit is a safety net for the old deadlock, not a performance assertion.
    completed = subprocess.run(
        [sys.executable, "-c", code, source],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )

    assert completed.returncode == 0, completed.stderr
    assert completed.stdout.strip() == "finished"
