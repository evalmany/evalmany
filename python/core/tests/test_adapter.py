"""Tests of `trialkit.core.adapter`, the runner-independent part of a runner adapter.

They mirror `packages/core/test/adapter.test.ts`. A test here plays the runner: it declares the
tests of a suite, runs them in order on one event loop, and calls `close`.
"""

from __future__ import annotations

import asyncio
import inspect
import subprocess
import sys
import traceback
from dataclasses import dataclass, replace
from typing import Any

import pytest

from python.core.tests.support import MemoryReporter, assert_frames_of_core_are_hidden, asynctest
from trialkit.core import (
    CaseResult,
    Dataset,
    EvalCase,
    EvalDefinition,
    Event,
    InfrastructureError,
    RunResult,
    ScoreValue,
    TrialContext,
    is_infrastructure_error,
    rate,
    run_eval,
    scorer,
    tag,
)
from trialkit.core import adapter as adapter_module
from trialkit.core._errors import is_misuse
from trialkit.core._hashing import config_hash
from trialkit.core.adapter import (
    CHECKS_TEST,
    DEFAULT_TRIAL_TIMEOUT_MS,
    Suite,
    SuiteTest,
    TestReport,
    TrialPolicy,
    create_suite,
    start_run,
)

RIGHT = "right"


@scorer(name="exact", version="1")
def right(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    """Passes when the task returns `right`."""
    passed = output == RIGHT
    return ScoreValue(1.0 if passed else 0.0, passed, f"got {output}")


async def task(text: str, ctx: TrialContext) -> str:
    """The input says what to do: `throw` raises an error with a cause, `skip` calls `ctx.skip`."""
    if text == "throw":
        try:
            raise ConnectionError("connection refused")
        except ConnectionError as cause:
            raise RuntimeError("task failed") from cause
    if text == "skip":
        ctx.skip("no account")
    return text


def define(
    cases: list[EvalCase[str, str]], *, name: str = "report", **fields: Any
) -> EvalDefinition[str, str, str]:
    return EvalDefinition(
        name=name,
        dataset=Dataset(id=name, cases=cases),
        task=task,
        scorers=[right],
        **fields,
    )


# One case for each outcome that a test can see, and a set check over the cases.
OUTCOMES = define(
    [
        EvalCase(id="passes", input=RIGHT),
        EvalCase(id="fails", input="wrong"),
        EvalCase(id="errors", input="throw"),
        EvalCase(id="known-bug", input="wrong", xfail="bug 7"),
        EvalCase(id="fixed-bug", input=RIGHT, xfail="bug 8"),
        EvalCase(id="not-ready", input=RIGHT, skip="not ready"),
        EvalCase(id="no-account", input="skip"),
    ],
    checks=[rate("all pass").at_least(1)],
)

# Two cases that pass, and a set check that passes.
PASSING = define(
    [EvalCase(id="first", input=RIGHT), EvalCase(id="second", input=RIGHT)],
    name="passing",
    checks=[rate("all pass").at_least(1)],
)

# A case that passes, one that fails and one that skips, each with checks of its own.
CHECKED = define(
    [
        EvalCase(id="good", input=RIGHT, tags=["good"]),
        EvalCase(id="bad", input="wrong", tags=["bad"]),
        EvalCase(id="away", input="skip"),
    ],
    name="checked",
    checks=[
        rate("bad cases pass", where=tag("bad")).at_least(1),
        rate("good cases pass", where=tag("good")).at_least(1),
        rate("all cases pass").at_least(1),
    ],
)


def without_checks(definition: EvalDefinition[str, str, str]) -> EvalDefinition[str, str, str]:
    return replace(definition, checks=())


class Failing:
    """A reporter that raises, as a results file that cannot be created does."""

    def on_event(self, event: Any) -> None:
        if event["type"] == "RunStarted":
            raise OSError("disk full")


@dataclass(frozen=True)
class Executed:
    """What a test gave: its report, or the error that fails it."""

    report: TestReport | None
    error: Exception | None


def find(suite: Suite, name: str) -> SuiteTest:
    test = next((candidate for candidate in suite.tests if candidate.name == name), None)
    assert test is not None, f"no test {name!r}"
    return test


async def execute(suite: Suite, name: str) -> Executed:
    """Runs the test with this name."""
    try:
        return Executed(await find(suite, name).run(), None)
    except Exception as error:
        return Executed(None, error)


async def execute_all(suite: Suite) -> Executed:
    """Runs every test of the suite in order, as a runner does, and returns what the last gave."""
    last: Executed | None = None
    for test in suite.tests:
        last = await execute(suite, test.name)
    assert last is not None, "the suite has no test"
    return last


async def results_of(definition: EvalDefinition[str, str, str]) -> dict[str, CaseResult]:
    """The case results of a real run, by case id."""
    result = await run_eval(definition)
    return {case.case_id: case for case in result.cases}


def message_of(error: Exception | None) -> str:
    assert error is not None, "the test did not fail"
    return str(error)


def error_of_start_run(definition: EvalDefinition[Any, Any, Any], **options: Any) -> Exception:
    """The error that `start_run` raises for the same definition and options."""
    with pytest.raises((TypeError, ValueError)) as raised:
        asyncio.run(start_run(definition, **options))
    return raised.value


class TestModule:
    def test_exports_the_documented_names_and_nothing_else(self) -> None:
        assert sorted(adapter_module.__all__) == [
            "ASSERT_SCORE",
            "ASSERT_VERSION",
            "Body",
            "CHECKS_TEST",
            "CaseMarks",
            "DEFAULT_TRIAL_TIMEOUT_MS",
            "EvalSettings",
            "EvalSuite",
            "EvalTest",
            "EvalTestContext",
            "LOG_ATTACHMENT",
            "Metadata",
            "Run",
            "RunnerTest",
            "Suite",
            "SuiteTest",
            "TestReport",
            "TrialPolicy",
            "check_case_marks",
            "create_eval_suite",
            "create_suite",
            "eval_settings",
            "format_logs",
            "is_log_entry",
            "misuse",
            "named_cases",
            "resolve_policy",
            "start_run",
            "trial_counts",
        ]

    def test_does_not_use_a_test_runner(self) -> None:
        # Another test runner must be able to use it, so it imports none.
        code = (
            "import sys; import trialkit.core.adapter; "
            "bad = [m for m in ('pytest', '_pytest', 'unittest') if m in sys.modules]; "
            "sys.exit(len(bad))"
        )

        completed = subprocess.run([sys.executable, "-c", code], capture_output=True, check=False)

        assert completed.returncode == 0, completed.stderr.decode()

    def test_the_report_is_not_a_test_class_for_pytest(self) -> None:
        # pytest collects each class that starts with `Test` from the module that imports it.
        assert TestReport.__test__ is False

    def test_the_set_checks_test_has_the_name_that_the_docs_give(self) -> None:
        assert CHECKS_TEST == "set checks"
        assert DEFAULT_TRIAL_TIMEOUT_MS == 120_000


class TestDeclaration:
    def test_has_one_test_for_each_case_in_dataset_order_and_set_checks_after_them(self) -> None:
        suite = create_suite(OUTCOMES)

        assert suite.name == "report"
        assert [test.name for test in suite.tests] == [
            *(case.id for case in OUTCOMES.dataset.cases),
            "set checks",
        ]

    def test_rejects_an_invalid_inherited_trial_count(self) -> None:
        defaults = TrialPolicy(trials=0, verdict="all", early_stop=True, error_retries=0)
        with pytest.raises(ValueError, match="trials must be an integer >= 1, got 0"):
            create_suite(OUTCOMES, defaults)

    def test_has_no_set_checks_test_when_the_eval_has_no_set_checks(self) -> None:
        assert "set checks" not in [
            test.name for test in create_suite(without_checks(OUTCOMES)).tests
        ]
        assert "set checks" not in [
            test.name for test in create_suite(replace(OUTCOMES, checks=[])).tests
        ]

    def test_names_the_suite_with_the_name_option_and_with_the_eval_name_without_it(self) -> None:
        assert create_suite(OUTCOMES, name="report [model a]").name == "report [model a]"
        assert create_suite(OUTCOMES, name=None).name == "report"

    def test_does_nothing_else_the_run_starts_when_the_first_test_runs(self) -> None:
        reporter = MemoryReporter()

        create_suite(OUTCOMES, reporters=[reporter])

        assert reporter.events == []

    def test_accepts_every_option_that_an_adapter_takes(self) -> None:
        suite = create_suite(
            OUTCOMES,
            name="report [model a]",
            reporters=[],
            trial_timeout_ms=30_000,
            labels={"model": "a"},
            config={"model": "a", "effort": "low"},
            partial_checks="fail",
            token_budget=1000,
            filter=lambda case: True,
        )

        assert suite.name == "report [model a]"

    def test_takes_the_options_of_start_run_and_a_name_with_the_same_types_and_defaults(
        self,
    ) -> None:
        def options(function: Any) -> dict[str, tuple[Any, Any]]:
            return {
                name: (parameter.default, parameter.annotation)
                for name, parameter in inspect.signature(function).parameters.items()
                if parameter.kind is inspect.Parameter.KEYWORD_ONLY
            }

        suite, run = options(create_suite), options(start_run)

        # Definition suites add look-ahead; the runner owns cancellation.
        assert suite.keys() == run.keys() | {"name", "concurrency"}
        assert {name: suite[name] for name in run} == run

    @pytest.mark.parametrize(("name", "shown"), [("", '""'), (5, "5"), (["a"], '["a"]')])
    def test_rejects_a_suite_name_that_is_not_a_non_empty_string_and_names_the_value(
        self, name: Any, shown: str
    ) -> None:
        with pytest.raises(TypeError) as raised:
            create_suite(OUTCOMES, name=name)

        assert str(raised.value) == f"name must be a non-empty string, got {shown}"

    def test_checks_the_name_of_the_eval_also_when_the_name_option_replaces_it(self) -> None:
        # The run records the name of the eval in `RunStarted`, so it must be valid.
        unnamed = replace(OUTCOMES, name="")

        for name in (None, "named"):
            with pytest.raises(TypeError) as raised:
                create_suite(unnamed, name=name)

            assert str(raised.value) == 'name must be a non-empty string, got ""'

    def test_rejects_a_wrong_definition_when_the_suite_is_declared_not_in_each_test(self) -> None:
        # A runner collects the test module once. The error must show there, with the line that
        # made the suite, and not as one failure for each test.
        wrong = replace(OUTCOMES, scorers=[])
        expected = error_of_start_run(wrong)

        with pytest.raises(TypeError) as raised:
            create_suite(wrong)

        assert str(raised.value) == str(expected) == 'eval "report" needs at least one scorer'

    @pytest.mark.parametrize(
        "options",
        [
            {"trial_timeout_ms": 0},
            {"trial_timeout_ms": 1.5},
            {"trial_timeout_ms": 2**31},
            {"trial_timeout_ms": float("inf")},
            {"token_budget": 0},
            {"token_budget": float("nan")},
            {"partial_checks": "maybe"},
            {"labels": {"model": 1}},
            {"labels": "model=a"},
            {"config": "model=a"},
            {"config": ["model"]},
            {"config": {"temperature": float("nan")}},
            {"config": {"prompt": "cut \ud83d"}},
        ],
        ids=str,
    )
    def test_raises_what_start_run_raises_for_an_option_but_when_the_suite_is_declared(
        self, options: dict[str, Any]
    ) -> None:
        expected = error_of_start_run(OUTCOMES, **options)

        with pytest.raises(type(expected)) as raised:
            create_suite(OUTCOMES, **options)

        assert str(raised.value) == str(expected)

    def test_rejects_an_eval_with_no_case_when_the_suite_is_declared_with_the_error_of_start_run(
        self,
    ) -> None:
        # A suite with no case has no test, so nothing else could report the problem.
        empty = replace(OUTCOMES, dataset=Dataset(id="empty", cases=[]))
        expected = error_of_start_run(empty)

        with pytest.raises(TypeError) as raised:
            create_suite(empty)

        assert str(raised.value) == str(expected) == 'dataset "empty" has no cases'

    @pytest.mark.parametrize(
        "ids",
        [("a", "a"), (5,), ("",), ("a", None)],
        ids=["two cases with one id", "a number", "an empty string", "None"],
    )
    def test_rejects_a_case_id_that_cannot_name_a_test_with_the_error_of_start_run(
        self, ids: tuple[Any, ...]
    ) -> None:
        definition = replace(
            OUTCOMES,
            dataset=Dataset(id="ids", cases=[EvalCase(id=id, input=RIGHT) for id in ids]),
        )
        expected = error_of_start_run(definition)

        with pytest.raises(TypeError) as raised:
            create_suite(definition)

        assert str(raised.value) == str(expected)

    def test_rejects_a_case_that_has_the_id_of_the_set_checks_test(self) -> None:
        definition = define(
            [EvalCase(id="a", input=RIGHT), EvalCase(id="set checks", input=RIGHT)],
            checks=[rate("all pass").at_least(1)],
        )

        with pytest.raises(TypeError, match=r'has a case with id "set checks"'):
            create_suite(definition)

        # Without set checks there is no such test, so the id is free.
        assert create_suite(without_checks(definition)).name == "report"

    def test_names_the_dataset_by_the_eval_name_in_that_error_when_the_dataset_has_no_id(
        self,
    ) -> None:
        cases = [EvalCase(id="set checks", input=RIGHT)]
        definition = define(cases, checks=[rate("all pass").at_least(1)])

        with pytest.raises(TypeError) as raised:
            create_suite(replace(definition, dataset=Dataset(cases=cases)))

        assert str(raised.value) == (
            'dataset "report" has a case with id "set checks", the name of the test for the set '
            "checks; rename the case"
        )

    def test_takes_no_signal_the_runner_cancels_the_asyncio_task_of_the_test(self) -> None:
        with pytest.raises(TypeError, match="signal"):
            create_suite(OUTCOMES, signal=object())  # type: ignore[call-arg]

    def test_validates_concurrency_when_the_suite_is_declared(self) -> None:
        with pytest.raises(ValueError, match="concurrency must be"):
            create_suite(OUTCOMES, concurrency=0)

    def test_infers_the_types_from_the_definition(self) -> None:
        # mypy checks this: no generic argument. `input` is a `str` only if the types are inferred.
        async def length(text: str, ctx: TrialContext) -> int:
            return len(text)

        @scorer(name="length", version="1")
        def is_three(case: EvalCase[str, int], output: int, ctx: TrialContext) -> ScoreValue:
            passed = output == case.expected
            return ScoreValue(1.0 if passed else 0.0, passed)

        suite = create_suite(
            EvalDefinition(
                name="inferred",
                dataset=Dataset(id="inferred", cases=[EvalCase(id="a", input="abc", expected=3)]),
                task=length,
                scorers=[is_three],
            ),
            labels={"source": "test"},
        )

        assert [test.name for test in suite.tests] == ["a"]


class TestCaseTests:
    @asynctest
    async def test_passes_a_case_that_passed(self) -> None:
        assert await execute(create_suite(OUTCOMES), "passes") == Executed(TestReport("pass"), None)

    @asynctest
    async def test_fails_a_case_that_failed_with_its_reason_then_each_failing_score(self) -> None:
        error = (await execute(create_suite(OUTCOMES), "fails")).error

        # An `AssertionError` fails a test in every runner, and it is no infrastructure problem.
        assert isinstance(error, AssertionError)
        assert not is_infrastructure_error(error)
        assert message_of(error) == (
            "0/1 trials passed, needs 1; exact: got wrong\n  trial 1: exact: got wrong"
        )

    @asynctest
    async def test_describes_a_score_that_has_no_reason_and_the_error_of_a_trial_in_a_failed_case(
        self,
    ) -> None:
        async def flaky(text: str, ctx: TrialContext) -> str:
            if ctx.trial == 1:
                raise ConnectionError("connection refused")
            return text

        @scorer(name="length", version="1")
        def low(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
            return ScoreValue(0.25, passed=False)

        # The first trial errors and is retried. The second fails, and `all` cannot pass any more.
        definition = EvalDefinition(
            name="flaky",
            dataset=Dataset(id="flaky", cases=[EvalCase(id="case", input="x")]),
            task=flaky,
            scorers=[low],
            trials=2,
            error_retries=1,
        )

        error = (await execute(create_suite(definition), "case")).error

        assert message_of(error).split("\n")[1:] == [
            "  trial 1: ConnectionError: connection refused",
            "  trial 2: length: value 0.25",
        ]

    @asynctest
    async def test_errors_a_case_that_errored_with_one_line_and_the_error_of_the_task_as_its_cause(
        self,
    ) -> None:
        error = (await execute(create_suite(OUTCOMES), "errors")).error

        assert isinstance(error, InfrastructureError)
        assert is_infrastructure_error(error)
        # One line: the counts, the verdict and the reason. A runner shows the traceback once, as
        # the cause, with the frames of the task.
        assert message_of(error) == "0/0 trials passed, 1 error, needs 1; RuntimeError: task failed"
        cause = error.__cause__
        assert isinstance(cause, RuntimeError)
        assert str(cause) == "task failed"
        assert isinstance(cause.__cause__, ConnectionError)
        frames = [frame.f_code.co_name for frame, _ in traceback.walk_tb(cause.__traceback__)]
        assert "task" in frames

    @asynctest
    async def test_gives_only_the_reason_of_a_trial_error_that_has_no_exception(self) -> None:
        # A trial that takes too long ends in `error`, and no task code raised for it. The
        # timeout is what this test checks, so it is a real timer: 20 ms.
        async def hangs(text: str, ctx: TrialContext) -> str:
            await asyncio.Event().wait()
            return text

        definition = define([EvalCase(id="case", input="x")])
        suite = create_suite(replace(definition, task=hangs), trial_timeout_ms=20)

        error = (await execute(suite, "case")).error

        assert isinstance(error, InfrastructureError)
        assert message_of(error) == (
            "0/0 trials passed, 1 error, needs 1; TimeoutError: trial timed out after 20 ms"
        )
        assert error.__cause__ is None

    @asynctest
    async def test_takes_the_cause_of_the_last_trial_that_ended_in_error(self) -> None:
        async def flaky(text: str, ctx: TrialContext) -> str:
            raise ConnectionError(f"refused in trial {ctx.trial}")

        definition = replace(
            define([EvalCase(id="case", input="x")]),
            task=flaky,
            trials=1,
            error_retries=1,
        )

        error = (await execute(create_suite(definition), "case")).error

        assert isinstance(error, InfrastructureError)
        assert message_of(error).startswith("0/0 trials passed, 2 errors, needs 1; ")
        assert str(error.__cause__) == "refused in trial 2"

    @pytest.mark.parametrize(
        ("second", "verdict", "counts"),
        [
            ("pass", "all", "1/1 trials passed, 1 error, needs 3"),
            ("fail by an error of the task", "majority", "0/1 trials passed, 1 error, needs 2"),
        ],
    )
    @asynctest
    async def test_has_no_cause_when_a_later_trial_superseded_the_error_and_the_run_finished(
        self, second: str, verdict: str, counts: str
    ) -> None:
        closing: list[asyncio.Future[RunResult]] = []

        async def flaky(text: str, ctx: TrialContext) -> str:
            if ctx.trial == 1:
                raise ConnectionError("refused in trial 1")
            # `Run.finish()` stops later trials without cancelling this active case.
            # Suite.close() instead cancels active work, so it is not the operation under test.
            current = suite._run
            assert current is not None
            closing.append(asyncio.ensure_future(current.finish()))
            if second != "pass":
                raise TypeError("bad json")
            return RIGHT

        definition = replace(
            define([EvalCase(id="case", input="x", expected="x")]),
            task=flaky,
            trials=3,
            verdict=verdict,  # type: ignore[arg-type]
            error_retries=1,
        )
        suite = create_suite(definition)

        error = (await execute(suite, "case")).error
        await closing[0]
        await suite.close()

        assert isinstance(error, InfrastructureError)
        assert message_of(error) == f"{counts}; run finished before the verdict"
        # The error of trial 1 is no reason of the case: a later trial did not err.
        assert error.__cause__ is None

    @asynctest
    async def test_skips_a_case_that_did_not_run_with_the_reason(self) -> None:
        suite = create_suite(OUTCOMES)

        assert (await execute(suite, "not-ready")).report == TestReport("skip", "not ready")
        assert (await execute(suite, "no-account")).report == TestReport("skip", "no account")

    @asynctest
    async def test_skips_an_xfail_case_and_passes_an_xpass_case_with_a_warning(self) -> None:
        suite = create_suite(OUTCOMES)

        assert (await execute(suite, "known-bug")).report == TestReport("skip", "xfail: bug 7")
        assert (await execute(suite, "fixed-bug")).report == TestReport(
            "pass", warning="marked xfail (bug 8) but passed; remove the mark"
        )

    @asynctest
    async def test_applies_the_options_to_the_run_a_filter_skips_the_cases_that_it_drops(
        self,
    ) -> None:
        suite = create_suite(OUTCOMES, filter=lambda case: case.id != "passes")

        assert (await execute(suite, "passes")).report == TestReport("skip", "filtered out")


class TestSetChecksTest:
    @asynctest
    async def test_fails_when_a_check_failed_and_lists_every_check(self) -> None:
        error = (await execute_all(create_suite(CHECKED))).error

        assert isinstance(error, AssertionError)
        lines = message_of(error).split("\n")
        assert lines[0] == "1 of 3 set checks failed"
        assert lines[1].startswith("✗ bad cases pass: fail — ")
        assert lines[2].startswith("✓ good cases pass: pass — ")
        assert lines[3:] == ["- all cases pass: skip — partial: 2 of 3 cases ran"]

    @asynctest
    async def test_fails_when_a_check_errored(self) -> None:
        def no_such_tag(case: EvalCase[Any, Any]) -> bool:
            raise KeyError("no such tag")

        broken = rate("broken", where=no_such_tag).at_least(1)

        error = (await execute_all(create_suite(replace(PASSING, checks=[broken])))).error

        lines = message_of(error).split("\n")
        assert lines[0] == "1 of 1 set checks failed"
        assert lines[1].startswith("! broken: error — ")
        assert "no such tag" in lines[1]

    @asynctest
    async def test_passes_when_every_check_passed(self) -> None:
        assert (await execute_all(create_suite(PASSING))).report == TestReport("pass")

    @asynctest
    async def test_skips_when_every_check_skipped_for_example_when_no_case_ran(self) -> None:
        report = (await execute(create_suite(OUTCOMES), "set checks")).report

        # Six cases are covered: the case with a `skip` mark in the dataset never is.
        assert report == TestReport("skip", "- all pass: skip — partial: 0 of 6 cases ran")

    @asynctest
    async def test_passes_with_a_warning_that_lists_the_checks_that_skipped_when_only_some_did(
        self,
    ) -> None:
        ran = rate("ran", where=lambda case: case.id == "passes").at_least(1)
        suite = create_suite(replace(OUTCOMES, checks=[ran, rate("all").at_least(1)]))
        await execute(suite, "passes")

        report = (await execute(suite, "set checks")).report

        assert report == TestReport("pass", warning="- all: skip — partial: 1 of 6 cases ran")

    @asynctest
    async def test_fails_a_partial_check_with_the_option_partial_checks_fail(self) -> None:
        suite = create_suite(OUTCOMES, partial_checks="fail")

        error = (await execute(suite, "set checks")).error

        assert message_of(error).startswith(
            "1 of 1 set checks failed\n✗ all pass: fail — partial: 0 of 6"
        )

    @pytest.mark.parametrize("outcome", ["xfail", "xpass"])
    @asynctest
    async def test_an_xfail_only_check_is_not_partial_when_an_unrelated_case_skips(
        self, outcome: str
    ) -> None:
        reporter = MemoryReporter()
        suite = create_suite(
            EvalDefinition(
                name="known only",
                dataset=Dataset(
                    id="known only",
                    cases=[
                        EvalCase(
                            id="known",
                            input="wrong" if outcome == "xfail" else RIGHT,
                            xfail="bug 7",
                        ),
                        EvalCase(id="live", input="skip"),
                    ],
                ),
                task=task,
                scorers=[right],
                checks=[rate("known only", where=lambda case: case.id == "known").at_least(1)],
            ),
            reporters=[reporter],
        )

        assert (await execute_all(suite)).report == TestReport(
            "skip", "- known only: skip — every covered case is xfail or xpass"
        )
        assert await suite.close() == []
        assert reporter.events[-1]["summary"]["ok"] is True


class TestOrderAndRetries:
    @asynctest
    async def test_fails_a_case_that_runs_after_set_checks_and_says_why(self) -> None:
        suite = create_suite(OUTCOMES)
        await execute(suite, "set checks")

        error = (await execute(suite, "passes")).error

        assert isinstance(error, RuntimeError)
        assert message_of(error) == (
            'report > passes ran after "set checks", which ends the run. '
            "The tests of an eval must run in order: do not randomize or reorder them."
        )

    @asynctest
    async def test_runs_a_case_once_a_retry_gets_the_first_result_also_after_set_checks(
        self,
    ) -> None:
        calls: list[str] = []

        async def counting(text: str, ctx: TrialContext) -> str:
            calls.append(text)
            return await task(text, ctx)

        suite = create_suite(replace(OUTCOMES, task=counting))
        first = await execute(suite, "fails")
        await execute(suite, "set checks")

        retried = await execute(suite, "fails")

        assert calls == ["wrong"]
        # The same error object, not a copy: a retry of a failed test fails the same way.
        assert retried.error is first.error

    @asynctest
    async def test_a_case_that_ran_before_set_checks_gets_its_first_result_again_after_it(
        self,
    ) -> None:
        suite = create_suite(OUTCOMES)
        first = await execute(suite, "passes")
        await execute(suite, "set checks")

        assert await execute(suite, "passes") == first

    @asynctest
    async def test_does_not_run_the_task_of_a_case_that_runs_after_set_checks(self) -> None:
        calls: list[str] = []

        async def counting(text: str, ctx: TrialContext) -> str:
            calls.append(text)
            return text

        suite = create_suite(replace(PASSING, task=counting))
        await execute(suite, "set checks")

        first = await execute(suite, "first")
        second = await execute(suite, "first")

        assert calls == []
        # A second call, for example the retry of a plugin, gets the same error.
        assert second.error is first.error

    @asynctest
    async def test_runs_the_set_checks_once_a_retry_of_their_test_gets_the_first_result(
        self,
    ) -> None:
        suite = create_suite(OUTCOMES)
        first = await execute(suite, "set checks")

        assert await execute(suite, "set checks") == first


class TestTracebackOfAFailedTest:
    @pytest.mark.parametrize(
        ("definition", "name"),
        [(OUTCOMES, "fails"), (OUTCOMES, "errors"), (CHECKED, "set checks")],
        ids=["a failed case", "an errored case", "failed set checks"],
    )
    @asynctest
    async def test_hides_its_own_frames_from_a_runner_that_reads_tracebackhide(
        self, definition: EvalDefinition[str, str, str], name: str
    ) -> None:
        # pytest and IPython hide a frame that sets `__tracebackhide__`, so a failed test shows its
        # message and not the frames of the adapter.
        suite = create_suite(definition)
        for test in suite.tests:
            if test.name == name:
                break
            await execute(suite, test.name)

        error = (await execute(suite, name)).error

        assert error is not None
        frames = [frame for frame, _ in traceback.walk_tb(error.__traceback__)]
        adapter_frames = [f for f in frames if f.f_code.co_filename == adapter_module.__file__]
        assert adapter_frames
        assert all(frame.f_locals.get("__tracebackhide__") is True for frame in adapter_frames)


class TestStartingAndClosing:
    @asynctest
    async def test_starts_the_run_with_the_first_test_that_runs_and_close_ends_it(self) -> None:
        received = asyncio.Event()
        types: list[str] = []

        class Reporter:
            async def on_event(self, event: Event) -> None:
                types.append(event["type"])
                received.set()

        suite = create_suite(PASSING, reporters=[Reporter()])
        assert types == []

        await execute(suite, "first")

        # The event is the signal. 120 s is the scheduling allowance, not a startup speed limit.
        await asyncio.wait_for(received.wait(), timeout=120)
        assert types[0] == "RunStarted"
        assert "RunCompleted" not in types
        assert await suite.close() == []
        assert types[-1] == "RunCompleted"

    @asynctest
    async def test_closes_the_reporters_once_also_when_the_eval_has_no_set_checks(self) -> None:
        closed: list[str] = []

        class Closing:
            def on_event(self, event: Any) -> None:
                pass

            def close(self) -> None:
                closed.append("closed")

        suite = create_suite(without_checks(PASSING), reporters=[Closing()])
        await execute_all(suite)

        await suite.close()

        assert closed == ["closed"]

    @asynctest
    async def test_finishes_a_run_whose_set_checks_test_did_not_run(self) -> None:
        reporter = MemoryReporter()
        suite = create_suite(PASSING, reporters=[reporter])
        await execute(suite, "first")

        await suite.close()

        # `close` ran the set checks that no test ran: the one check skipped, as it is partial.
        assert reporter.types()[-2:] == ["CheckCompleted", "RunCompleted"]

    @asynctest
    async def test_does_nothing_when_no_test_ran(self) -> None:
        reporter = MemoryReporter()

        assert await create_suite(PASSING, reporters=[reporter]).close() == []
        assert reporter.events == []

    @asynctest
    async def test_returns_the_same_lines_when_it_is_called_twice(self) -> None:
        suite = create_suite(PASSING, reporters=[Failing()])
        await execute_all(suite)

        assert await suite.close() == await suite.close()

    @asynctest
    async def test_fails_close_and_not_a_test_when_a_reporter_failed(self) -> None:
        suite = create_suite(PASSING, reporters=[Failing()])

        assert (await execute_all(suite)).error is None
        assert await suite.close() == ["reporter error: OSError: disk full"]

    @asynctest
    async def test_fails_every_test_with_the_error_of_a_run_that_cannot_start(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # `create_suite` checks the eval, so no wrong eval gets here. Starting can still fail, for
        # example when a reporter cannot be reached.
        async def cannot_start(*_: Any, **__: Any) -> Any:
            raise OSError("no disk")

        monkeypatch.setattr(adapter_module, "begin_run", cannot_start)
        suite = create_suite(OUTCOMES)

        first = await execute(suite, "passes")
        checks = await execute(suite, "set checks")

        assert isinstance(first.error, OSError)
        assert message_of(first.error) == "no disk"
        assert message_of(checks.error) == "no disk"
        # The tests reported the error, so the closing call has nothing to add.
        assert await suite.close() == []

    @asynctest
    async def test_gives_the_run_the_options_of_the_suite(self) -> None:
        reporter = MemoryReporter()
        suite = create_suite(
            PASSING,
            reporters=[reporter],
            labels={"model": "a"},
            config={"model": "a", "effort": "low"},
            trial_timeout_ms=30_000,
            token_budget=1000,
        )

        await execute(suite, "first")
        await suite.close()

        started = reporter.events[0]
        assert started["labels"] == {"model": "a"}
        assert started["config"] == {"model": "a", "effort": "low"}
        assert started["configHash"] == config_hash({"model": "a", "effort": "low"})

    @asynctest
    async def test_gives_a_run_no_config_when_the_suite_has_none(self) -> None:
        reporter = MemoryReporter()
        suite = create_suite(PASSING, reporters=[reporter])

        await execute(suite, "first")
        assert await suite.close() == []

        started = reporter.events[0]
        assert "config" not in started
        assert "configHash" not in started


class TestARunWithNoVerdict:
    """A skipped test does not fail, so a run in which every case skipped looks like a pass."""

    @staticmethod
    def skipping(*cases: EvalCase[str, str], **fields: Any) -> EvalDefinition[str, str, str]:
        """An eval in which each case that has the input `skip` calls `ctx.skip`."""
        return define(list(cases), name="skipping", **fields)

    @asynctest
    async def test_says_so_when_every_case_called_ctx_skip(self) -> None:
        definition = self.skipping(
            EvalCase(id="a", input="skip"),
            EvalCase(id="b", input="skip"),
            checks=[rate("all pass").at_least(1)],
        )
        suite = create_suite(definition)

        last = await execute_all(suite)

        # The tests skip, and a skipped test does not fail: only `close` can say that nothing ran.
        assert last.report is not None
        assert last.report.status == "skip"
        lines = await suite.close()
        assert lines[0] == "no case ran to a verdict"
        # The set check skipped, and each case skipped while it ran: the check is partial as well.
        assert len(lines) == 2
        assert lines[1].startswith(
            'set checks are partial: 2 of 2 cases skipped while they ran: "a" (no account), '
            '"b" (no account).'
        )

    @asynctest
    async def test_says_so_without_a_line_for_the_checks_when_the_eval_has_none(self) -> None:
        definition = self.skipping(EvalCase(id="a", input="skip"))
        suite = create_suite(definition)

        await execute_all(suite)

        assert await suite.close() == ["no case ran to a verdict"]

    @asynctest
    async def test_says_so_when_a_filter_dropped_every_case(self) -> None:
        suite = create_suite(PASSING, filter=lambda case: False)

        await execute_all(suite)

        lines = await suite.close()
        assert lines[0] == "no case ran to a verdict"
        assert lines[1].startswith(
            'set checks are partial: 2 of 2 cases skipped while they ran: "first" (filtered out), '
            '"second" (filtered out).'
        )

    @asynctest
    async def test_says_so_when_every_case_has_a_skip_mark(self) -> None:
        suite = create_suite(define([EvalCase(id="a", input=RIGHT, skip="later")], name="marked"))

        await execute_all(suite)

        assert await suite.close() == ["no case ran to a verdict"]

    @asynctest
    async def test_says_nothing_when_a_case_came_to_a_verdict_and_the_others_skipped(self) -> None:
        definition = self.skipping(
            EvalCase(id="away", input="skip"), EvalCase(id="passes", input=RIGHT)
        )
        suite = create_suite(definition)

        await execute_all(suite)

        assert await suite.close() == []

    @asynctest
    async def test_counts_xfail_and_xpass_as_verdicts(self) -> None:
        definition = define(
            [
                EvalCase(id="known-bug", input="wrong", xfail="bug 7"),
                EvalCase(id="fixed-bug", input=RIGHT, xfail="bug 8"),
            ],
            name="marked",
        )
        suite = create_suite(definition)

        await execute_all(suite)

        assert await suite.close() == []

    @asynctest
    async def test_says_nothing_when_the_runner_selected_the_set_checks_test_only(self) -> None:
        # `pytest -k "set checks"` runs no case. Nobody ran an eval wrongly: the selection is the
        # reason, and the set checks skip.
        suite = create_suite(PASSING)

        report = (await execute(suite, "set checks")).report

        assert report is not None
        assert report.status == "skip"
        assert await suite.close() == []

    @asynctest
    async def test_says_nothing_when_the_run_is_not_ok_the_failed_tests_say_it(self) -> None:
        suite = create_suite(define([EvalCase(id="fails", input="wrong")], name="failing"))

        assert (await execute_all(suite)).error is not None
        assert await suite.close() == []

    @asynctest
    async def test_says_nothing_when_every_case_errored_the_failed_tests_say_it(self) -> None:
        suite = create_suite(define([EvalCase(id="errors", input="throw")], name="erroring"))

        assert isinstance((await execute_all(suite)).error, InfrastructureError)
        assert await suite.close() == []

    @asynctest
    async def test_puts_the_line_after_the_errors_of_reporters(self) -> None:
        suite = create_suite(
            define([EvalCase(id="away", input="skip")], name="away"), reporters=[Failing()]
        )

        await execute_all(suite)

        assert await suite.close() == [
            "reporter error: OSError: disk full",
            "no case ran to a verdict",
        ]


def partial_line(skipped: int, counted: int, cases: str) -> str:
    """The line of `close` for set checks that are partial because cases skipped while they ran."""
    return (
        f"set checks are partial: {skipped} of {counted} cases skipped while they ran: {cases}. "
        "A set check over part of the cases is not a pass. "
        "Make the cases run, or mark them `skip` in the dataset."
    )


class TestSetChecksOverPartOfTheCases:
    """A set check over part of its cases skips, and a skipped test does not fail."""

    @staticmethod
    def checked(*cases: EvalCase[str, str], **fields: Any) -> EvalDefinition[str, str, str]:
        return define(list(cases), name="partial", checks=[rate("all pass").at_least(1)], **fields)

    @asynctest
    async def test_names_a_case_that_skipped_while_it_ran(self) -> None:
        suite = create_suite(
            self.checked(EvalCase(id="a", input=RIGHT), EvalCase(id="b", input="skip"))
        )

        await execute_all(suite)

        assert await suite.close() == [partial_line(1, 2, '"b" (no account)')]

    @asynctest
    async def test_does_not_count_a_case_that_the_dataset_marks_skip(self) -> None:
        reporter = MemoryReporter()
        suite = create_suite(
            self.checked(
                EvalCase(id="a", input=RIGHT),
                EvalCase(id="b", input="skip"),
                EvalCase(id="c", input=RIGHT, skip="later"),
            ),
            reporters=[reporter],
        )
        await execute_all(suite)

        assert await suite.close() == [partial_line(1, 2, '"b" (no account)')]
        assert reporter.events[-1]["summary"]["ok"] is False

    @asynctest
    async def test_names_five_cases_and_counts_the_others(self) -> None:
        skipping = [EvalCase(id=f"s{n}", input="skip") for n in range(7)]
        suite = create_suite(self.checked(EvalCase(id="a", input=RIGHT), *skipping))

        await execute_all(suite)

        names = ", ".join(f'"s{n}" (no account)' for n in range(5))
        assert await suite.close() == [partial_line(7, 8, f"{names} and 2 more")]

    @asynctest
    async def test_names_a_case_that_the_filter_dropped(self) -> None:
        suite = create_suite(
            self.checked(EvalCase(id="a", input=RIGHT), EvalCase(id="b", input=RIGHT)),
            filter=lambda case: case.id == "a",
        )

        await execute_all(suite)

        assert await suite.close() == [partial_line(1, 2, '"b" (filtered out)')]

    @asynctest
    async def test_leaves_out_the_parentheses_for_a_case_that_gave_no_reason(self) -> None:
        async def silent(text: str, ctx: TrialContext) -> str:
            if text == "skip":
                ctx.skip("")
            return text

        suite = create_suite(
            replace(
                self.checked(EvalCase(id="a", input=RIGHT), EvalCase(id="b", input="skip")),
                task=silent,
            )
        )

        await execute_all(suite)

        assert await suite.close() == [partial_line(1, 2, '"b"')]

    @asynctest
    async def test_says_nothing_about_a_case_that_did_not_run_because_the_runner_dropped_it(
        self,
    ) -> None:
        reporter = MemoryReporter()
        suite = create_suite(
            self.checked(EvalCase(id="a", input=RIGHT), EvalCase(id="b", input=RIGHT)),
            reporters=[reporter],
        )

        # A name filter of the runner: only `a` and the set checks run.
        await execute(suite, "a")
        report = (await execute(suite, CHECKS_TEST)).report

        assert report is not None
        assert report.status == "skip"
        assert await suite.close() == []
        assert reporter.events[-1]["summary"]["ok"] is True

    @asynctest
    async def test_says_nothing_when_partial_checks_fail_makes_the_test_of_the_checks_fail(
        self,
    ) -> None:
        suite = create_suite(
            self.checked(EvalCase(id="a", input=RIGHT), EvalCase(id="b", input="skip")),
            partial_checks="fail",
        )

        assert (await execute_all(suite)).error is not None
        assert await suite.close() == []

    @asynctest
    async def test_says_nothing_when_no_set_check_skipped(self) -> None:
        definition = define(
            [EvalCase(id="a", input=RIGHT, tags=["x"]), EvalCase(id="b", input="skip")],
            name="partial",
            checks=[rate("x pass", where=tag("x")).at_least(1)],
        )
        suite = create_suite(definition)

        await execute_all(suite)

        assert await suite.close() == []

    @asynctest
    async def test_puts_the_line_after_the_one_for_a_run_that_stopped_early(self) -> None:
        suite = create_suite(
            self.checked(EvalCase(id="a", input=RIGHT), EvalCase(id="b", input="skip")),
            reporters=[Failing()],
        )

        await execute_all(suite)

        assert await suite.close() == [
            "reporter error: OSError: disk full",
            partial_line(1, 2, '"b" (no account)'),
        ]


class TestATokenBudgetThatNothingCounts:
    """`token_budget` counts the tokens that reach `ctx.add_usage`, and nothing else."""

    @staticmethod
    def spending(tokens: int) -> EvalDefinition[str, str, str]:
        async def spend(text: str, ctx: TrialContext) -> str:
            ctx.add_usage(input_tokens=tokens)
            return text

        return replace(define([EvalCase(id="a", input=RIGHT)], name="spending"), task=spend)

    @asynctest
    async def test_says_so_when_no_trial_reported_a_token(self) -> None:
        suite = create_suite(PASSING, token_budget=1000)

        await execute_all(suite)

        assert await suite.close() == [
            "token_budget set but the task reported no usage: call ctx.add_usage"
        ]

    @asynctest
    async def test_says_nothing_when_a_trial_reported_tokens(self) -> None:
        suite = create_suite(self.spending(7), token_budget=1000)

        await execute_all(suite)

        assert await suite.close() == []

    @asynctest
    async def test_says_nothing_without_a_budget(self) -> None:
        suite = create_suite(PASSING)

        await execute_all(suite)

        assert await suite.close() == []

    @asynctest
    async def test_says_nothing_about_the_budget_when_no_case_ran_a_trial(self) -> None:
        suite = create_suite(define([EvalCase(id="a", input="skip")], name="away"), token_budget=5)

        await execute_all(suite)

        assert await suite.close() == ["no case ran to a verdict"]


class TestAWrongCallIsNotAnInfrastructureError:
    """A mistake in the eval fails the test with the class of the error, as core raised it."""

    @asynctest
    async def test_a_scorer_that_returns_a_bad_result_fails_the_test_as_a_type_error(self) -> None:
        @scorer(name="bad", version="1")
        def bad(case: EvalCase[str, str], output: str, ctx: TrialContext) -> Any:
            return 0.5

        definition = replace(define([EvalCase(id="a", input=RIGHT)]), scorers=[bad])
        suite = create_suite(definition)

        error = (await execute_all(suite)).error

        assert type(error) is TypeError
        assert is_misuse(error)
        assert not is_infrastructure_error(error)
        assert message_of(error).startswith(
            '0/0 trials passed, 1 error, needs 1; TypeError: scorer "bad" returned 0.5'
        )

    @asynctest
    async def test_a_refused_ctx_call_of_the_task_fails_the_test_as_its_own_error(self) -> None:
        async def attaching(text: str, ctx: TrialContext) -> str:
            ctx.attach("run", {"reserved": True})
            return text

        suite = create_suite(
            replace(define([EvalCase(id="a", input=RIGHT)]), task=attaching), reporters=[]
        )

        error = (await execute_all(suite)).error

        assert type(error) is TypeError
        assert is_misuse(error)
        assert 'the name "run" is reserved' in message_of(error)

    @asynctest
    async def test_the_traceback_of_the_test_error_points_at_the_call_that_core_refused(
        self,
    ) -> None:
        async def attaching(text: str, ctx: TrialContext) -> str:
            ctx.attach("run", {"reserved": True})
            return text

        suite = create_suite(replace(define([EvalCase(id="a", input=RIGHT)]), task=attaching))

        error = (await execute_all(suite)).error

        assert error is not None
        lines = "".join(traceback.format_exception(error))
        assert 'ctx.attach("run", {"reserved": True})' in lines


class TestWhatTheTestDoesWithAnErrorOfTheEval:
    """An error that the task or a scorer raises fails the test, unless it is about infrastructure.

    The test of an infrastructure error is an `InfrastructureError`, and the test of any other
    error is an `AssertionError` with the message of the error.
    """

    @asynctest
    async def test_an_error_that_the_task_raises_fails_the_test_with_its_message(self) -> None:
        async def raising(text: str, ctx: TrialContext) -> str:
            raise TypeError("the app has a bug")

        suite = create_suite(replace(define([EvalCase(id="a", input=RIGHT)]), task=raising))

        error = (await execute_all(suite)).error

        # The error of the app is no infrastructure problem and no wrong call: the answer fails.
        assert type(error) is AssertionError
        assert not is_misuse(error)
        assert not is_infrastructure_error(error)
        assert message_of(error) == (
            "0/1 trials passed, needs 1; TypeError: the app has a bug\n"
            "  trial 1: TypeError: the app has a bug"
        )
        # A runner shows the traceback of the task as the cause.
        assert isinstance(error.__cause__, TypeError)

    @asynctest
    async def test_an_error_that_a_scorer_raises_fails_the_test_with_its_message(self) -> None:
        @scorer(name="raises", version="1")
        def raises(case: EvalCase[str, str], output: str, ctx: TrialContext) -> Any:
            raise TypeError("the scorer has a bug")

        suite = create_suite(replace(define([EvalCase(id="a", input=RIGHT)]), scorers=[raises]))

        error = (await execute_all(suite)).error

        assert type(error) is AssertionError
        assert message_of(error) == (
            "0/1 trials passed, needs 1; raises: the scorer has a bug\n"
            "  trial 1: raises: the scorer has a bug"
        )

    @asynctest
    async def test_an_infrastructure_error_that_a_scorer_raises_ends_the_case_in_error(
        self,
    ) -> None:
        @scorer(name="judge", version="1")
        def judge(case: EvalCase[str, str], output: str, ctx: TrialContext) -> Any:
            raise ConnectionError("the judge is unreachable")

        suite = create_suite(replace(define([EvalCase(id="a", input=RIGHT)]), scorers=[judge]))

        error = (await execute_all(suite)).error

        assert isinstance(error, InfrastructureError)
        assert message_of(error) == (
            "0/0 trials passed, 1 error, needs 1; ConnectionError: the judge is unreachable"
        )


class TestTracebackOfADeclaration:
    @pytest.mark.parametrize(
        "wrong",
        [
            {"scorers": []},
            {"task": 5},
            {"name": ""},
            {"checks": [rate("no threshold")]},
            pytest.param(
                {"dataset": Dataset(id="bad", cases=[EvalCase(id="a", input=object())])},
                id="a case whose input is not JSON",
            ),
            {"trials": 0},
            {"verdict": "once"},
        ],
        ids=str,
    )
    def test_hides_the_frames_of_core_so_that_a_runner_shows_the_line_that_declared_the_suite(
        self, wrong: dict[str, Any]
    ) -> None:
        with pytest.raises((TypeError, ValueError)) as raised:
            create_suite(replace(OUTCOMES, **wrong))

        assert_frames_of_core_are_hidden(raised.value)

    @pytest.mark.parametrize(
        "options",
        [
            {"trial_timeout_ms": 0},
            {"labels": {"a": 1}},
            {"config": "x"},
            {"config": {"a": float("nan")}},
            {"filter": "x"},
            {"reporters": 5},
        ],
        ids=str,
    )
    def test_hides_the_frames_of_core_also_for_an_option(self, options: dict[str, Any]) -> None:
        with pytest.raises((TypeError, ValueError)) as raised:
            create_suite(OUTCOMES, **options)

        assert_frames_of_core_are_hidden(raised.value)


class TestARunThatStoppedEarly:
    @staticmethod
    def spending() -> EvalDefinition[str, str, str]:
        """Each trial uses 10 tokens."""

        async def spend(text: str, ctx: TrialContext) -> str:
            ctx.add_usage(input_tokens=10)
            return text

        return replace(
            define(
                [EvalCase(id="first", input=RIGHT), EvalCase(id="second", input=RIGHT)],
                name="spending",
            ),
            task=spend,
        )

    @asynctest
    async def test_fails_close_when_the_token_budget_kept_a_case_from_starting(self) -> None:
        suite = create_suite(self.spending(), token_budget=10)

        assert (await execute(suite, "first")).report == TestReport("pass")
        # The skipped test does not fail: the suite fails in `close`.
        assert (await execute(suite, "second")).report == TestReport(
            "skip", "token budget of 10 reached"
        )
        assert await suite.close() == [
            "run stopped early by tokenBudget: not every case ran to a verdict"
        ]

    @asynctest
    async def test_does_not_fail_close_when_the_last_trial_used_the_budget_up(self) -> None:
        suite = create_suite(self.spending(), token_budget=20)

        await execute_all(suite)

        assert await suite.close() == []

    @asynctest
    async def test_lists_the_reporter_errors_and_the_early_stop_together(self) -> None:
        suite = create_suite(self.spending(), token_budget=10, reporters=[Failing()])
        await execute_all(suite)

        assert await suite.close() == [
            "reporter error: OSError: disk full",
            "run stopped early by tokenBudget: not every case ran to a verdict",
        ]

    @asynctest
    async def test_fails_the_test_of_a_case_whose_filter_raised_and_names_the_error_as_the_cause(
        self,
    ) -> None:
        def broken(case: EvalCase[Any, Any]) -> bool:
            if case.id == "second":
                raise KeyError("bad filter")
            return True

        suite = create_suite(self.spending(), filter=broken)

        assert (await execute(suite, "first")).report == TestReport("pass")
        failed = await execute(suite, "second")
        assert isinstance(failed.error, KeyError)
        assert await suite.close() == [
            "run stopped early by error: not every case ran to a verdict"
        ]

    @asynctest
    async def test_cancelling_the_asyncio_task_of_a_test_cancels_the_trial_and_stops_the_run(
        self,
    ) -> None:
        entered = asyncio.Event()
        cancelled = asyncio.Event()
        reporter = MemoryReporter()

        async def hangs(text: str, ctx: TrialContext) -> str:
            entered.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                raise
            return text

        suite = create_suite(
            replace(define([EvalCase(id="hangs", input=RIGHT)]), task=hangs),
            reporters=[reporter],
        )
        task = asyncio.ensure_future(find(suite, "hangs").run())
        await entered.wait()

        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

        assert cancelled.is_set()
        # No case ended in `fail`, but a started case has no result: the run is not clean.
        assert await suite.close() == [
            "run stopped early by signal: not every case ran to a verdict"
        ]
        completed = reporter.events[-1]
        assert completed["summary"]["ok"] is False
        assert completed["summary"]["stoppedBy"] == "signal"
