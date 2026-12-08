"""The test form in `trialkit.core.adapter`: the options, the cases, and the body as trials.

The shared fixtures (`test_spec_test_form.py`) pin the outcomes that both languages must agree on.
These tests check what is Python's own: the declaration, the threads, the end of a trial, and the
traceback of a failed test. A test here plays the runner, as the tests of `create_suite` do.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import contextlib
import gc
import inspect
import threading
import traceback
import warnings
import weakref
from collections.abc import Callable, Coroutine, Mapping
from pathlib import Path
from time import perf_counter
from types import SimpleNamespace
from typing import Any, cast

import pytest

from python.core.tests.support import (
    MemoryReporter,
    assert_frames_of_core_are_hidden,
    asynctest,
    loop_problems,
    nested,
)
from python.core.tests.test_lifecycle_regressions import start_trial_timeout_after, until_set
from trialkit.core import (
    AtLeast,
    CaseResult,
    EvalCase,
    InfrastructureError,
    ScoreValue,
    TrialContext,
    rate,
    scorer,
)
from trialkit.core._errors import SkipSignal, is_misuse
from trialkit.core._hashing import config_hash
from trialkit.core._policy import TrialPolicy, resolve_policy
from trialkit.core._testform import BodyProgram, _is_hidden
from trialkit.core.adapter import (
    Body,
    CaseMarks,
    EvalSettings,
    EvalSuite,
    EvalTest,
    EvalTestContext,
    TestReport,
    create_eval_suite,
    create_suite,
    eval_settings,
)

# Scheduling allowance for an event that must happen. Not a bound on speed.
LOOP_LIMIT_S = 120


def expire_first_trial_after(
    monkeypatch: pytest.MonkeyPatch, entered: asyncio.Event, expire: asyncio.Event
) -> None:
    """Fire the first trial deadline when `expire` is set, and only after `entered`."""
    from trialkit.core import _run as run_module
    from trialkit.core import _trial as trial_module

    armed = False
    offset = 0.0
    monkeypatch.setattr(
        run_module, "time", SimpleNamespace(perf_counter=lambda: perf_counter() + offset)
    )

    class Controlled:
        def __getattr__(self, name: str) -> Any:
            return getattr(asyncio, name)

        async def wait(
            self,
            tasks: Any,
            *,
            timeout: float | None = None,
            return_when: Any = asyncio.ALL_COMPLETED,
        ) -> Any:
            nonlocal armed, offset
            if timeout is not None and not armed:
                armed = True
                await until_set(entered)
                await until_set(expire)
                offset += timeout + 0.001
                return set(), set(tasks)
            return await asyncio.wait(tasks, return_when=return_when)

    monkeypatch.setattr(trial_module, "asyncio", Controlled())


class Missing(Exception):
    """An error that only the tests of this module raise."""


def echo(text: str) -> str:
    return text


@scorer(name="exact", version="1")
def exact(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    passed = output == case.expected
    return ScoreValue(1.0 if passed else 0.0, passed, f"expected {case.expected}, got {output}")


def settings(**options: Any) -> EvalSettings:
    return eval_settings("classify", task=options.pop("task", echo), **options)


def suite_of(*ids: str, reporters: list[Any] | None = None, **options: Any) -> EvalSuite:
    return create_eval_suite(
        settings(**options), [(case_id, CaseMarks()) for case_id in ids], reporters=reporters or []
    )


async def run_all(
    suite: EvalSuite, body: Body | Mapping[str, Body]
) -> dict[str, TestReport | Exception]:
    """Runs the body as every case of the suite, in order, and then its set checks.

    A mapping gives the body of each case by its name.
    """
    reports: dict[str, TestReport | Exception] = {}
    for test in suite.cases:
        try:
            reports[test.name] = await test.run(
                body[test.name] if isinstance(body, Mapping) else body
            )
        except Exception as error:
            reports[test.name] = error
    if suite.checks is not None:
        try:
            reports[suite.checks.name] = await suite.checks.run()
        except Exception as error:
            reports[suite.checks.name] = error
    return reports


async def passes(test: EvalTestContext) -> None:
    await test.run("x")


def case_of(reporter: MemoryReporter, case_id: str) -> dict[str, Any]:
    (event,) = [
        e for e in reporter.events if e["type"] == "CaseCompleted" and e["caseId"] == case_id
    ]
    return event


# --- the options of the eval ------------------------------------------------------------------


class TestEvalSettings:
    def test_takes_the_options_of_the_definition_form_and_of_create_suite_with_their_defaults(
        self,
    ) -> None:
        def options(function: Any) -> dict[str, tuple[Any, Any]]:
            return {
                name: (parameter.default, parameter.annotation)
                for name, parameter in inspect.signature(function).parameters.items()
                if parameter.kind is inspect.Parameter.KEYWORD_ONLY
            }

        mine, suite = options(eval_settings), options(create_suite)

        # Test bodies stay in runner order, so only definition suites have concurrency.
        assert {name: mine[name] for name in suite if name not in {"name", "concurrency"}} == {
            name: suite[name] for name in suite if name not in {"name", "concurrency"}
        }
        # And the rest are the task, the four fields of the policy, the checks and the errors
        # that mean a failure.
        assert set(mine) - set(suite) == {
            "task",
            "trials",
            "verdict",
            "early_stop",
            "error_retries",
            "checks",
            "assertion_errors",
        }
        policy_fields = ("trials", "verdict", "early_stop", "error_retries")
        assert all(mine[field][0] is None for field in policy_fields)
        assert eval_settings("classify", task=echo).policy == resolve_policy(None, None, None, None)

        shared = resolve_policy(trials=3, verdict="majority", early_stop=False, error_retries=1)
        assert eval_settings("classify", shared, task=echo).policy == shared

    def test_rejects_an_invalid_inherited_trial_count(self) -> None:
        defaults = TrialPolicy(trials=0, verdict="all", early_stop=True, error_retries=0)
        with pytest.raises(ValueError, match="trials must be an integer >= 1, got 0"):
            eval_settings("invalid", defaults, task=echo)

    def test_resolves_the_policy_and_keeps_the_task_and_the_checks(self) -> None:
        check = rate("all pass").at_least(1)

        resolved = settings(trials=3.0, verdict="majority", checks=[check])

        assert resolved.policy == TrialPolicy(
            trials=3, verdict="majority", early_stop=True, error_retries=0
        )
        assert resolved.checks == (check,)
        assert resolved.name == "classify"
        assert resolved.task is echo
        assert resolved.task_takes_context is False

    def test_takes_none_as_the_default_of_each_option(self) -> None:
        resolved = settings(
            trials=None,
            verdict=None,
            early_stop=None,
            error_retries=None,
            checks=None,
            reporters=None,
            trial_timeout_ms=None,
            labels=None,
            config=None,
            filter=None,
            partial_checks=None,
            token_budget=None,
        )

        assert resolved.policy == resolve_policy(None, None, None, None)
        assert resolved.checks == ()
        assert resolved.options.trial_timeout_ms == 120_000
        assert resolved.options.partial_checks == "skip"
        assert resolved.options.config is None

    def test_reads_whether_the_task_takes_the_context(self) -> None:
        assert settings(task=lambda text, ctx: text).task_takes_context is True
        assert settings(task=lambda text: text).task_takes_context is False

    def test_always_counts_an_assertion_error_as_a_failure(self) -> None:
        assert settings().assertion_errors == (AssertionError,)
        assert settings(assertion_errors=(KeyError,)).assertion_errors == (AssertionError, KeyError)

    @pytest.mark.parametrize(
        ("options", "error", "message"),
        [
            ({"task": 5}, TypeError, "task must be a function, got 5"),
            pytest.param(
                {"task": lambda: 1},
                TypeError,
                "task must take (input) or (input, ctx)",
                id="a task without parameters",
            ),
            ({"trials": 0}, ValueError, "trials must be an integer >= 1, got 0"),
            ({"trials": 1.5}, ValueError, "trials must be an integer >= 1, got 1.5"),
            ({"error_retries": -1}, ValueError, "error_retries must be an integer >= 0"),
            ({"verdict": "most"}, ValueError, "verdict must be 'all', 'majority' or"),
            (
                {"verdict": AtLeast(4), "trials": 3},
                ValueError,
                "verdict needs 4 passes, but there are 3 trials",
            ),
            ({"early_stop": "no"}, TypeError, 'early_stop must be a boolean, got "no"'),
            (
                {"checks": "check"},
                TypeError,
                'checks must be a list or tuple of set checks, got "check"',
            ),
            (
                {"checks": [rate("a"), rate("b")]},
                TypeError,
                'checks[0].evaluate must be a function, got undefined; rate("a") has no threshold',
            ),
            (
                {"checks": [rate("a").at_least(1), rate("a").at_least(1)]},
                TypeError,
                'two checks are named "a"; give each a name',
            ),
            (
                {"trial_timeout_ms": 0},
                ValueError,
                "trial_timeout_ms must be an integer from 1 to 2147483647, got 0",
            ),
            ({"token_budget": 0}, ValueError, "token_budget must be a positive integer, got 0"),
            ({"partial_checks": "maybe"}, ValueError, "partial_checks must be 'skip' or 'fail'"),
            ({"labels": {"model": 1}}, TypeError, "labels.model must be a string, got 1"),
            ({"config": "model=a"}, TypeError, 'config must be a JSON object, got "model=a"'),
            ({"config": {"t": float("nan")}}, TypeError, "config must be JSON: NaN is not valid"),
            pytest.param(
                {"reporters": [object()]},
                TypeError,
                "reporters[0].on_event must be a function",
                id="a reporter without on_event",
            ),
            ({"filter": 5}, TypeError, "filter must be a function, got 5"),
        ],
        ids=str,
    )
    def test_checks_each_option_when_the_eval_is_declared(
        self, options: dict[str, Any], error: type[Exception], message: str
    ) -> None:
        with pytest.raises(error) as raised:
            settings(**options)

        assert str(raised.value).startswith(message)
        assert_frames_of_core_are_hidden(raised.value)

    @pytest.mark.parametrize("name", ["", 5, None, ["a"]])
    def test_rejects_a_name_that_is_not_a_non_empty_string(self, name: Any) -> None:
        with pytest.raises(TypeError) as raised:
            eval_settings(name, task=echo)

        assert str(raised.value).startswith("name must be a non-empty string, got ")

    @asynctest
    async def test_makes_a_new_suite_with_a_run_of_its_own_each_time(self) -> None:
        calls: list[str] = []

        def counting(text: str) -> str:
            calls.append(text)
            return text

        declared = settings(task=counting)
        first = create_eval_suite(declared, [("a", CaseMarks())])
        second = create_eval_suite(declared, [("a", CaseMarks())])

        await run_all(first, passes)
        await run_all(second, passes)

        assert calls == ["x", "x"]
        assert await first.close() == await second.close() == []

    @asynctest
    async def test_gives_each_suite_a_run_with_its_own_copy_of_the_config(self) -> None:
        config = {"model": "a", "tools": ["search"]}
        declared = settings(config=config)
        first, second = MemoryReporter(), MemoryReporter()

        class Altering:
            def on_event(self, event: Any) -> None:
                if event["type"] == "RunStarted":
                    event["config"]["tools"].append("calc")

        for reporter in (Altering(), first, second):
            suite = create_eval_suite(declared, [("a", CaseMarks())], reporters=[reporter])
            await run_all(suite, passes)
            await suite.close()

        assert config == {"model": "a", "tools": ["search"]}
        for reporter in (first, second):
            assert reporter.events[0]["config"] == config
            assert reporter.events[0]["configHash"] == config_hash(config)

    @asynctest
    async def test_keeps_each_registration_config_hash_and_labels_in_its_sessions(self) -> None:
        declared = settings(config={"model": ["a"]}, labels={"model": "a"})
        captured = declared.options.config
        assert captured is not None
        config, _ = captured
        first, second, resumed = MemoryReporter(), MemoryReporter(), MemoryReporter()
        cases = [("a", CaseMarks())]

        original = create_eval_suite(declared, cases, reporters=[first])
        config["model"][0] = "b"
        declared.options.labels["model"] = "b"
        another = create_eval_suite(declared, cases, reporters=[second])
        config["model"][0] = "later"
        declared.options.labels["model"] = "later"

        for suite in (original, another, original.new_session(resumed)):
            assert (await suite.cases[0].run(passes)).status == "pass"
            assert await suite.close() == []

        for reporter, model, runs in ((first, "a", 2), (second, "b", 1), (resumed, "a", 1)):
            starts = [event for event in reporter.events if event["type"] == "RunStarted"]
            assert len(starts) == runs
            for event in starts:
                assert (event["config"], event["labels"]) == ({"model": [model]}, {"model": model})
                assert event["configHash"] == config_hash(event["config"])


def wrong(**marks: Any) -> CaseMarks:
    """The marks of a case, with values of the wrong kind: the arguments have no type."""
    return CaseMarks(**marks)


# Cases that `create_eval_suite` refuses, and the message of the `TypeError`. The values are
# wrong on purpose, so the rows have no type.
BAD_CASES: list[tuple[list[Any], str]] = [
    ([], 'dataset "classify" has no cases'),
    ([("a", CaseMarks()), ("a", CaseMarks())], 'dataset "classify" has two cases with id "a"'),
    ([("", CaseMarks())], 'dataset.cases[0].id must be a non-empty string, got ""'),
    ([(5, CaseMarks())], "dataset.cases[0].id must be a non-empty string, got 5"),
    (
        [("a", wrong(tags="x"))],
        'dataset.cases[0].tags must be a list or tuple of strings, got "x"',
    ),
    (
        [("a", wrong(tags=["x", 1]))],
        'dataset.cases[0].tags must be a list or tuple of strings, got ["x",1]',
    ),
    (
        [("a", wrong(metadata=["x"]))],
        "dataset.cases[0].metadata must map strings to strings, finite numbers or booleans",
    ),
    (
        [("a", wrong(metadata={"k": Missing()}))],
        "dataset.cases[0].metadata must map strings to strings, finite numbers or booleans",
    ),
    ([("a", wrong(skip=5))], "dataset.cases[0].skip must be a non-empty string, got 5"),
    ([("a", wrong(xfail=5))], "dataset.cases[0].xfail must be a non-empty string, got 5"),
    ([("a", wrong(skip=""))], 'dataset.cases[0].skip must be a non-empty string, got ""'),
    ([("a", wrong(xfail=False))], "dataset.cases[0].xfail must be a non-empty string, got false"),
    ([("a", {"tags": []})], "cases[0] must have a CaseMarks, got {'tags': []}"),
]


# --- the cases of the eval --------------------------------------------------------------------


class TestCreateEvalSuite:
    def test_has_one_test_for_each_case_in_order_and_set_checks_after_them(self) -> None:
        suite = create_eval_suite(
            settings(checks=[rate("all pass").at_least(1)]),
            [("b", CaseMarks()), ("a", CaseMarks()), ("test_ticket[x-1]", CaseMarks())],
        )

        assert [test.name for test in suite.cases] == ["b", "a", "test_ticket[x-1]"]
        assert suite.checks is not None
        assert suite.checks.name == "set checks"
        assert suite.name == "classify"

    def test_has_no_set_checks_test_when_the_eval_has_no_set_checks(self) -> None:
        assert suite_of("a").checks is None

    def test_does_nothing_else_the_run_starts_when_the_first_test_runs(self) -> None:
        reporter = MemoryReporter()

        suite_of("a", reporters=[reporter])

        assert reporter.events == []

    @pytest.mark.parametrize(("cases", "message"), BAD_CASES, ids=str)
    def test_checks_the_cases_when_the_suite_is_made(self, cases: list[Any], message: str) -> None:
        with pytest.raises(TypeError) as raised:
            create_eval_suite(settings(), cases)

        assert str(raised.value) == message
        assert_frames_of_core_are_hidden(raised.value)

    def test_rejects_a_case_that_has_the_id_of_the_set_checks_test_only_with_set_checks(
        self,
    ) -> None:
        with pytest.raises(TypeError, match='has a case with id "set checks"'):
            create_eval_suite(
                settings(checks=[rate("all pass").at_least(1)]), [("set checks", CaseMarks())]
            )

        assert [
            t.name for t in create_eval_suite(settings(), [("set checks", CaseMarks())]).cases
        ] == ["set checks"]

    @pytest.mark.parametrize("reporters", [False, 0, "", b"", bytearray(), {}, set(), iter(())])
    def test_rejects_nonsequence_reporters(self, reporters: Any) -> None:
        with pytest.raises(TypeError, match="reporters must be a list or tuple of reporters"):
            create_eval_suite(settings(), [("a", CaseMarks())], reporters=reporters)

    @pytest.mark.parametrize("reporters", [None, (), []])
    @asynctest
    async def test_no_appended_reporters_keeps_the_declared_reporter(self, reporters: Any) -> None:
        reporter = MemoryReporter()
        suite = create_eval_suite(
            settings(reporters=[reporter]), [("a", CaseMarks())], reporters=reporters
        )
        assert (await suite.cases[0].run(passes)).status == "pass"
        assert await suite.close() == []
        assert reporter.types().count("RunStarted") == 1

    def test_checks_an_appended_reporter_at_its_combined_index(self) -> None:
        suite = create_eval_suite(settings(reporters=[MemoryReporter()]), [("a", CaseMarks())])
        with pytest.raises(TypeError, match=r"reporters\[1\]\.on_event"):
            suite.new_session(cast("Any", object()))

    @asynctest
    async def test_gives_the_reporters_of_the_suite_the_events_after_the_reporters_of_the_eval(
        self,
    ) -> None:
        seen: list[str] = []

        class Named:
            def __init__(self, name: str) -> None:
                self.name = name

            def on_event(self, event: Any) -> None:
                if event["type"] == "RunStarted":
                    seen.append(self.name)

        suite = create_eval_suite(
            settings(reporters=[Named("eval")]), [("a", CaseMarks())], reporters=[Named("suite")]
        )

        await run_all(suite, passes)
        await suite.close()

        assert seen == ["eval", "suite"]


# --- the trials of a body ---------------------------------------------------------------------


class TestTheBodyIsTheTrials:
    @asynctest
    async def test_calls_the_body_once_for_each_trial_with_the_policy_of_the_eval(self) -> None:
        calls: list[int] = []

        async def body(test: EvalTestContext) -> None:
            calls.append(1)
            await test.run("x")
            assert len(calls) != 2, "the second trial fails"

        suite = suite_of("a", trials=3, verdict="majority", early_stop=False)

        report = await run_all(suite, body)

        # Three trials: pass, fail, pass. The majority passes.
        assert report["a"] == TestReport("pass")
        assert len(calls) == 3

    @asynctest
    async def test_runs_the_test_once_a_second_call_gets_the_first_result(self) -> None:
        calls: list[str] = []

        async def first(test: EvalTestContext) -> None:
            calls.append("first")
            await test.run("x")
            raise AssertionError("no")

        async def second(test: EvalTestContext) -> None:
            calls.append("second")

        suite = suite_of("a")
        results: list[BaseException] = []
        for body in (first, second):
            try:
                await suite.cases[0].run(body)
            except AssertionError as error:
                results.append(error)

        # A runner that retries a failed test gets the failure again, and nothing runs again.
        assert calls == ["first"]
        assert results[0] is results[1]
        await suite.close()

    @asynctest
    async def test_does_not_run_a_case_after_set_checks(self) -> None:
        calls: list[str] = []

        def task(text: str) -> str:
            calls.append(text)
            return text

        suite = suite_of("a", task=task, checks=[rate("all pass").at_least(1)])
        assert suite.checks is not None
        await suite.checks.run()

        with pytest.raises(RuntimeError) as raised:
            await suite.cases[0].run(passes)

        assert str(raised.value) == (
            'classify > a ran after "set checks", which ends the run. '
            "The tests of an eval must run in order: do not randomize or reorder them."
        )
        assert calls == []
        await suite.close()

    @asynctest
    async def test_skips_a_case_with_a_skip_mark_and_does_not_call_its_body(self) -> None:
        calls: list[int] = []

        async def body(test: EvalTestContext) -> None:
            calls.append(1)

        reporter = MemoryReporter()
        suite = create_eval_suite(
            settings(), [("later", CaseMarks(skip="not ready"))], reporters=[reporter]
        )

        report = await suite.cases[0].run(body)
        await suite.close()

        assert report == TestReport("skip", "not ready")
        assert calls == []
        assert "inputHash" not in case_of(reporter, "later")

    @asynctest
    async def test_gives_a_case_that_never_calls_run_no_input_hash(self) -> None:
        reporter = MemoryReporter()
        suite = suite_of("a", reporters=[reporter])

        async def body(test: EvalTestContext) -> None:
            assert 1 + 1 == 2

        await run_all(suite, body)
        await suite.close()

        event = case_of(reporter, "a")
        assert event["outcome"] == "pass"
        assert "inputHash" not in event

    @asynctest
    async def test_ignores_what_the_body_returns(self) -> None:
        async def body(test: EvalTestContext) -> str:
            return "ignored"

        assert (await run_all(suite_of("a"), body))["a"] == TestReport("pass")

    @asynctest
    async def test_close_says_that_no_case_ran_to_a_verdict_when_every_case_skipped(self) -> None:
        reporter = MemoryReporter()
        suite = suite_of("a", reporters=[reporter])

        async def body(test: EvalTestContext) -> None:
            test.skip("no account")

        report = await run_all(suite, body)

        assert report["a"] == TestReport("skip", "no account")
        assert await suite.close() == ["no case ran to a verdict"]

    @asynctest
    async def test_decides_the_set_checks_from_the_outcomes_of_the_cases(self) -> None:
        async def good(test: EvalTestContext) -> None:
            await test.run("x")

        async def bad(test: EvalTestContext) -> None:
            raise AssertionError("wrong")

        suite = suite_of("good", "bad", checks=[rate("all pass").at_least(1)])

        results = await run_all(suite, {"good": good, "bad": bad})

        assert results["good"] == TestReport("pass")
        assert isinstance(results["bad"], AssertionError)
        checks = results["set checks"]
        assert isinstance(checks, AssertionError)
        assert str(checks).startswith("1 of 1 set checks failed\n✗ all pass: fail")
        assert await suite.close() == []


# --- run and score ----------------------------------------------------------------------------


class TestRunAndScore:
    @asynctest
    async def test_runs_a_coroutine_body_on_the_loop_and_a_plain_body_in_a_worker_thread(
        self,
    ) -> None:
        loop_thread = threading.get_ident()
        threads: dict[str, int] = {}

        async def coroutine_body(test: EvalTestContext) -> None:
            threads["coroutine"] = threading.get_ident()
            await test.run("x")

        def plain_body(test: EvalTestContext) -> None:
            threads["plain"] = threading.get_ident()
            assert test.run_from_thread("x") == "x"

        await run_all(suite_of("a"), coroutine_body)
        await run_all(suite_of("a"), plain_body)

        assert threads["coroutine"] == loop_thread
        assert threads["plain"] != loop_thread

    @asynctest
    async def test_calls_a_plain_task_in_a_worker_thread_and_a_coroutine_task_on_the_loop(
        self,
    ) -> None:
        loop_thread = threading.get_ident()
        threads: dict[str, int] = {}

        def plain(text: str) -> str:
            threads["plain"] = threading.get_ident()
            return text

        async def coroutine(text: str) -> str:
            threads["coroutine"] = threading.get_ident()
            return text

        for task in (plain, coroutine):
            await run_all(suite_of("a", task=task), passes)

        assert threads["plain"] != loop_thread
        assert threads["coroutine"] == loop_thread

    @asynctest
    async def test_gives_the_task_the_trial_context_when_it_takes_one(self) -> None:
        seen: list[tuple[str, int]] = []
        reporter = MemoryReporter()

        def task(text: str, ctx: TrialContext) -> str:
            seen.append((ctx.case_id, ctx.trial))
            ctx.attach("request", {"text": text})
            ctx.add_usage(input_tokens=4, output_tokens=1)
            ctx.metric("latencyMs", 12)
            return text

        suite = suite_of("a", "b", task=task, trials=2, early_stop=False, reporters=[reporter])

        await run_all(suite, passes)
        await suite.close()

        assert seen == [("a", 1), ("a", 2), ("b", 1), ("b", 2)]
        summary = reporter.events[-1]["summary"]
        assert summary["usage"] == {"inputTokens": 16, "outputTokens": 4}
        # The task's own attachment comes first, then the `run` attachment of the call.
        names = [e["name"] for e in reporter.events if e["type"] == "AttachmentAdded"]
        assert names == ["request", "run"] * 4

    @asynctest
    async def test_refuses_the_attachment_name_run_with_the_text_of_the_fixture(self) -> None:
        reporter = MemoryReporter()

        def task(text: str, ctx: TrialContext) -> str:
            ctx.attach("run", 1)
            return text

        suite = suite_of("a", task=task, reporters=[reporter])

        report = await run_all(suite, passes)
        await suite.close()

        error = report["a"]
        assert type(error) is TypeError
        assert is_misuse(error)
        assert str(error).endswith(
            'TypeError: ctx.attach: the name "run" is reserved for the input and output of each '
            "task call"
        )

    @asynctest
    async def test_keeps_the_last_input_for_the_scorer_and_none_before_the_first_run(self) -> None:
        seen: list[Any] = []

        class Looking:
            name = "looking"
            version = "1"

            def score(self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
                seen.append(
                    (case.id, case.input, case.expected, list(case.tags), dict(case.metadata))
                )
                return ScoreValue(1.0, passed=True)

        suite = create_eval_suite(
            settings(),
            [("a", CaseMarks(tags=["t"], metadata={"k": 1}))],
        )

        async def body(test: EvalTestContext) -> None:
            await test.score(Looking(), "out")
            await test.run("first")
            await test.run("second")
            looking_again = type("Again", (Looking,), {"name": "again"})()
            await test.score(looking_again, "out", "expected")

        await run_all(suite, body)

        assert seen == [
            ("a", None, None, ["t"], {"k": 1}),
            ("a", "second", "expected", ["t"], {"k": 1}),
        ]
        await suite.close()

    @asynctest
    async def test_runs_a_plain_scorer_in_a_worker_thread_and_a_coroutine_scorer_on_the_loop(
        self,
    ) -> None:
        loop_thread = threading.get_ident()
        threads: dict[str, int] = {}

        @scorer(name="plain", version="1")
        def plain(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
            threads["plain"] = threading.get_ident()
            return ScoreValue(1.0, passed=True)

        @scorer(name="coroutine", version="1")
        async def coroutine(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
            threads["coroutine"] = threading.get_ident()
            return ScoreValue(1.0, passed=True)

        async def body(test: EvalTestContext) -> None:
            score = await test.score(plain, "x")
            assert (score.name, score.version, score.passed) == ("plain", "1", True)
            await test.score(coroutine, "x")

        await run_all(suite_of("a"), body)

        assert threads["plain"] != loop_thread
        assert threads["coroutine"] == loop_thread

    @asynctest
    async def test_a_score_that_did_not_pass_raises_an_assertion_error_that_the_body_may_catch(
        self,
    ) -> None:
        raised: list[BaseException] = []

        async def body(test: EvalTestContext) -> None:
            try:
                await test.score(exact, "x", "y")
            except AssertionError as error:
                raised.append(error)

        report = await run_all(suite_of("a"), body)

        assert [str(error) for error in raised] == ["exact: expected y, got x"]
        # The body passed, and the score stays recorded as a score that did not pass.
        assert report["a"] == TestReport("pass")

    @asynctest
    async def test_a_scorer_that_raises_another_error_has_a_failing_score_that_fails_like_any(
        self,
    ) -> None:
        raised: list[BaseException] = []
        reporter = MemoryReporter()

        @scorer(name="parses", version="2")
        def parses(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
            raise KeyError("total")

        async def catching(test: EvalTestContext) -> None:
            try:
                await test.score(parses, "x")
            except AssertionError as error:
                raised.append(error)

        async def leaving(test: EvalTestContext) -> None:
            await test.score(parses, "x")

        suite = suite_of("caught", "left", reporters=[reporter])
        report = await run_all(suite, {"caught": catching, "left": leaving})
        await suite.close()

        # `score` rejects like a score that did not pass: `<name>: <message>`. A body that catches
        # the error passes, with the failing score recorded, as for a score that did not pass.
        assert [str(error) for error in raised] == ["parses: 'total'"]
        assert report["caught"] == TestReport("pass")
        assert type(report["left"]) is AssertionError
        assert str(report["left"]) == "0/1 trials passed, needs 1; parses: 'total'"
        # What the scorer raised is the cause of the error that the body sees.
        assert isinstance(raised[0].__cause__, KeyError)
        trials = {e["caseId"]: e for e in reporter.events if e["type"] == "TrialCompleted"}
        failing = {
            "name": "parses",
            "version": "2",
            "value": 0,
            "pass": False,
            "reason": "'total'",
        }
        assert trials["caught"]["outcome"] == "pass"
        assert trials["caught"]["scores"][0] == failing
        assert trials["left"]["outcome"] == "fail"
        assert [(s["name"], s["pass"]) for s in trials["left"]["scores"]] == [
            ("parses", False),
            ("assert", False),
        ]
        assert "error" not in trials["left"]

    @asynctest
    async def test_an_infrastructure_error_of_a_scorer_ends_the_trial_in_error_also_when_caught(
        self,
    ) -> None:
        @scorer(name="judge", version="1")
        def judge(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
            raise ConnectionError("the judge cannot be reached")

        caught: list[BaseException] = []

        async def body(test: EvalTestContext) -> None:
            try:
                await test.score(judge, "x")
            except Exception as error:
                caught.append(error)

        reporter = MemoryReporter()
        suite = suite_of("a", reporters=[reporter])
        report = await run_all(suite, body)
        await suite.close()

        # The body gets the error of the scorer, and not a score that does not pass.
        assert [type(error) for error in caught] == [ConnectionError]
        assert isinstance(report["a"], InfrastructureError)
        assert str(report["a"]) == (
            "0/0 trials passed, 1 error, needs 1; ConnectionError: the judge cannot be reached"
        )
        (trial,) = [e for e in reporter.events if e["type"] == "TrialCompleted"]
        assert (trial["outcome"], trial["scores"]) == ("error", [])

    @asynctest
    async def test_a_scorer_that_skips_skips_the_case_and_a_body_may_catch_the_skip(self) -> None:
        @scorer(name="account", version="1")
        def account(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
            ctx.skip("no account")

        async def leaving(test: EvalTestContext) -> None:
            await test.score(account, "x")

        async def catching(test: EvalTestContext) -> None:
            with contextlib.suppress(SkipSignal):
                await test.score(account, "x")

        reporter = MemoryReporter()
        suite = suite_of("left", "caught", reporters=[reporter])
        report = await run_all(suite, {"left": leaving, "caught": catching})
        await suite.close()

        # A skip that leaves the body ends the case in `skip`, and the case has no trial result.
        assert report["left"] == TestReport("skip", "no account")
        # A body that catches the skip goes on, and its trial passes.
        assert report["caught"] == TestReport("pass")
        trials = [
            (e["caseId"], e["outcome"]) for e in reporter.events if e["type"] == "TrialCompleted"
        ]
        assert trials == [("caught", "pass")]

    @asynctest
    async def test_a_scorer_that_returns_a_bad_result_ends_the_trial_in_error_also_when_caught(
        self,
    ) -> None:
        @scorer(name="rich", version="1")
        def rich(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
            return ScoreValue(2.0, passed=True)  # The value of a score is from 0 to 1.

        caught: list[BaseException] = []

        async def body(test: EvalTestContext) -> None:
            try:
                await test.score(rich, "x")
            except Exception as error:
                caught.append(error)

        report = await run_all(suite_of("a"), body)

        assert [type(error) for error in caught] == [TypeError]
        assert is_misuse(caught[0])
        error = report["a"]
        assert type(error) is TypeError
        assert is_misuse(error)
        assert str(error).startswith(
            '0/0 trials passed, 1 error, needs 1; TypeError: scorer "rich" returned'
        )

    @asynctest
    async def test_records_the_data_of_a_score(self) -> None:
        @scorer(name="judge", version="1")
        def judge(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
            return ScoreValue(1.0, passed=True, reason="fine", data={"tokens": 3})

        async def body(test: EvalTestContext) -> None:
            await test.score(judge, "x")

        reporter = MemoryReporter()
        suite = suite_of("a", reporters=[reporter])
        await run_all(suite, body)
        await suite.close()

        (trial,) = [e for e in reporter.events if e["type"] == "TrialCompleted"]
        assert trial["scores"][0] == {
            "name": "judge",
            "version": "1",
            "value": 1,
            "pass": True,
            "reason": "fine",
            "data": {"tokens": 3},
        }

    @asynctest
    async def test_the_error_of_the_trial_is_the_first_wrong_call_also_when_the_body_catches_each(
        self,
    ) -> None:
        bad: Any = object()

        async def body(test: EvalTestContext) -> None:
            with contextlib.suppress(TypeError):
                await test.run(bad)  # The first wrong call.
            with contextlib.suppress(TypeError):
                test.score(bad, "x")  # type: ignore[unused-coroutine]

        report = await run_all(suite_of("a"), body)

        error = report["a"]
        assert type(error) is TypeError
        assert str(error).startswith(
            "0/0 trials passed, 1 error, needs 1; TypeError: run: the input must be JSON: "
        )

    @pytest.mark.parametrize(
        "scoring",
        ["passes", "does not pass", "raises", "raises infrastructure"],
    )
    @asynctest
    async def test_a_score_that_nobody_awaits_ends_the_trial_in_error_also_when_it_settled(
        self, scoring: str
    ) -> None:
        scored = asyncio.Event()
        problems = loop_problems()

        @scorer(name="late", version="1")
        async def late(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
            try:
                if scoring == "raises":
                    raise KeyError("total")
                if scoring == "raises infrastructure":
                    raise ConnectionError("the judge cannot be reached")
                return ScoreValue(1.0, scoring == "passes", "no reason")
            finally:
                scored.set()

        async def body(test: EvalTestContext) -> None:
            output = await test.run("x")
            test.score(late, output)  # type: ignore[unused-coroutine]
            # The scorer ends while the body goes on: its score has settled when the body returns,
            # and nobody read it. A failing score or an error that nobody reads would pass unseen.
            await asyncio.wait_for(scored.wait(), LOOP_LIMIT_S)
            await asyncio.sleep(0)

        reporter = MemoryReporter()
        suite = suite_of("a", reporters=[reporter])
        report = await run_all(suite, body)
        await suite.close()

        assert scored.is_set()
        error = report["a"]
        assert type(error) is TypeError
        assert is_misuse(error)
        assert str(error) == (
            "0/0 trials passed, 1 error, needs 1; TypeError: score() was not awaited"
        )
        assert case_of(reporter, "a")["reason"] == "TypeError: score() was not awaited"
        (trial,) = [e for e in reporter.events if e["type"] == "TrialCompleted"]
        assert (trial["outcome"], trial["scores"]) == ("error", [])
        # Nobody read the score, so its error is no error that the loop reports as unread.
        del report, error, suite
        gc.collect()
        assert problems == []

    @asynctest
    async def test_a_score_that_the_body_awaits_later_in_another_task_is_awaited(self) -> None:
        async def body(test: EvalTestContext) -> None:
            output = await test.run("x")
            pending = test.score(exact, output, "x")
            task = asyncio.ensure_future(pending)
            await asyncio.sleep(0)
            assert (await task).passed

        assert (await run_all(suite_of("a"), body))["a"] == TestReport("pass")

    @pytest.mark.parametrize(
        ("bad", "message"),
        [
            (object(), "score: scorer.name must be a non-empty string, got undefined"),
            (
                type("EmptyName", (), {"name": "", "version": "1", "score": print})(),
                'score: scorer.name must be a non-empty string, got ""',
            ),
            (
                type("NumberName", (), {"name": 5, "version": "1", "score": print})(),
                "score: scorer.name must be a non-empty string, got 5",
            ),
            (
                type("NoVersion", (), {"name": "n"})(),
                "score: scorer.version must be a non-empty string, got undefined",
            ),
            (
                type("EmptyVersion", (), {"name": "n", "version": "", "score": print})(),
                'score: scorer.version must be a non-empty string, got ""',
            ),
            (
                type("NumberVersion", (), {"name": "n", "version": 3, "score": print})(),
                "score: scorer.version must be a non-empty string, got 3",
            ),
            (
                type("NoScore", (), {"name": "n", "version": "1"})(),
                "score: scorer.score must be a function, got undefined",
            ),
            (
                type("TextScore", (), {"name": "n", "version": "1", "score": "x"})(),
                'score: scorer.score must be a function, got "x"',
            ),
        ],
        ids=[
            "no name",
            "an empty name",
            "a name that is a number",
            "no version",
            "an empty version",
            "a version that is a number",
            "no score function",
            "a score that is text",
        ],
    )
    @asynctest
    async def test_ends_the_trial_in_error_for_a_scorer_that_is_not_valid_also_when_caught(
        self, bad: Any, message: str
    ) -> None:
        async def body(test: EvalTestContext) -> None:
            with contextlib.suppress(TypeError):
                test.score(bad, "x")  # type: ignore[unused-coroutine]

        report = await run_all(suite_of("a"), body)

        error = report["a"]
        assert type(error) is TypeError
        assert is_misuse(error)
        assert str(error).endswith(f"TypeError: {message}")

    @asynctest
    async def test_blocks_a_plain_body_for_run_and_score(self) -> None:
        answers: list[Any] = []

        def body(test: EvalTestContext) -> None:
            output = test.run_from_thread("x")
            score = test.score_from_thread(exact, output, "x")
            answers.extend([output, score.passed])

        await run_all(suite_of("a"), body)
        assert answers == ["x", True]

    @pytest.mark.parametrize("call", ["run", "score"])
    @asynctest
    async def test_refuses_blocking_calls_on_the_loop_even_when_caught(self, call: str) -> None:
        reporter = MemoryReporter()
        calls: list[str] = []

        def task(text: str) -> str:
            calls.append("run")
            return text

        @scorer(name="blocked", version="1")
        def blocked(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
            calls.append("score")
            return ScoreValue(value=1, passed=True)

        async def on_the_loop(test: EvalTestContext) -> None:
            if call == "run":
                with pytest.raises(RuntimeError, match="block the thread"):
                    test.run_from_thread("x")
            else:
                with pytest.raises(RuntimeError, match="block the thread"):
                    test.score_from_thread(blocked, "x", "x")

        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            suite = suite_of("a", reporters=[reporter], task=task)
            result = (await run_all(suite, on_the_loop))["a"]
            await suite.close()
            assert type(result) is RuntimeError
            assert is_misuse(result)
            assert "block the thread" in str(result)
            # Release the error tracebacks before checking for unawaited coroutines.
            del suite, result
            gc.collect()
        assert [str(w.message) for w in caught if "never awaited" in str(w.message)] == []
        assert calls == []
        (trial,) = [event for event in reporter.events if event["type"] == "TrialCompleted"]
        assert (trial["outcome"], trial["errorClass"], trial["scores"]) == ("error", "misuse", [])


# --- assertion errors and the error of the task -----------------------------------------------


class TestWhatFailsAndWhatErrors:
    @asynctest
    async def test_fails_for_assertion_errors_the_classes_of_the_adapter_and_any_other_error(
        self,
    ) -> None:
        class Mismatch(AssertionError):
            pass

        class Failed(BaseException):
            """What `pytest.fail` raises: it is not an `Exception`."""

        async def mismatch(test: EvalTestContext) -> None:
            raise Mismatch("a mismatch")

        async def failed(test: EvalTestContext) -> None:
            raise Failed("failed")

        async def key(test: EvalTestContext) -> None:
            raise KeyError("a key")

        for body in (mismatch, failed, key):
            suite = create_eval_suite(settings(assertion_errors=(Failed,)), [("a", CaseMarks())])
            outcome = (await run_all(suite, body))["a"]
            # An error that says nothing about infrastructure is a failure, with its message.
            assert type(outcome) is AssertionError
            assert not isinstance(outcome, InfrastructureError)
            await suite.close()

    @asynctest
    async def test_the_message_of_the_error_is_the_reason_of_the_score_assert(self) -> None:
        async def key(test: EvalTestContext) -> None:
            raise KeyError("a key")

        async def empty(test: EvalTestContext) -> None:
            raise ValueError

        reporter = MemoryReporter()
        suite = suite_of("a", "b", reporters=[reporter])
        report = await run_all(suite, {"a": key, "b": empty})
        await suite.close()

        assert str(report["a"]) == "0/1 trials passed, needs 1; 'a key'"
        scores = {
            e["caseId"]: e["scores"] for e in reporter.events if e["type"] == "TrialCompleted"
        }
        assert scores == {
            "a": [
                {"name": "assert", "version": "1", "value": 0, "pass": False, "reason": "'a key'"}
            ],
            # An error with no message has the name of its class as the message.
            "b": [
                {
                    "name": "assert",
                    "version": "1",
                    "value": 0,
                    "pass": False,
                    "reason": "ValueError",
                }
            ],
        }

    @asynctest
    async def test_an_error_with_an_infrastructure_error_behind_it_ends_the_trial_in_error(
        self,
    ) -> None:
        async def wrapped(test: EvalTestContext) -> None:
            try:
                raise ConnectionError("refused")
            except ConnectionError as error:
                raise RuntimeError("model call failed") from error

        async def assertion(test: EvalTestContext) -> None:
            try:
                raise ConnectionError("refused")
            except ConnectionError:
                # The body asserts on purpose: that is a failure, whatever came before it.
                raise AssertionError("expected an answer") from None

        async def assertion_from(test: EvalTestContext) -> None:
            raise AssertionError("expected an answer") from ConnectionError("refused")

        report = await run_all(
            suite_of("a", "b", "c"), {"a": wrapped, "b": assertion, "c": assertion_from}
        )

        assert isinstance(report["a"], InfrastructureError)
        assert (
            str(report["a"])
            == "0/0 trials passed, 1 error, needs 1; RuntimeError: model call failed"
        )
        assert type(report["b"]) is AssertionError
        assert type(report["c"]) is AssertionError

    @asynctest
    async def test_an_assertion_error_that_is_not_the_one_of_the_task_is_a_failure(self) -> None:
        def task(text: str) -> str:
            raise AssertionError("invariant")

        async def body(test: EvalTestContext) -> None:
            try:
                await test.run("x")
            except AssertionError as error:
                # Another error object, with the same text: the body made it, so it is a failure.
                raise AssertionError(str(error)) from None

        report = await run_all(suite_of("a", task=task), body)

        assert isinstance(report["a"], AssertionError)
        assert not isinstance(report["a"], InfrastructureError)

    @asynctest
    async def test_a_failed_test_has_the_traceback_of_the_assertion_of_the_body(self) -> None:
        async def body(test: EvalTestContext) -> None:
            await test.run("x")
            raise AssertionError("the line that fails")

        suite = suite_of("a")
        report = await run_all(suite, body)

        error = report["a"]
        assert isinstance(error, AssertionError)
        frames = [frame for frame, _ in traceback.walk_tb(error.__traceback__)]
        assert "body" in [frame.f_code.co_name for frame in frames]
        # The frames of core are hidden from a runner that reads `__tracebackhide__`.
        core = [
            f for f in frames if "/src/trialkit/core/" in f.f_code.co_filename.replace("\\", "/")
        ]
        assert core
        assert all(frame.f_locals.get("__tracebackhide__") is True for frame in core)
        # The message has the counts, the verdict and the message of the assertion.
        assert str(error) == "0/1 trials passed, needs 1; the line that fails"
        await suite.close()

    @asynctest
    async def test_an_errored_test_has_the_traceback_of_the_task_as_its_cause(self) -> None:
        def task(text: str) -> str:
            raise ConnectionError("refused")

        async def body(test: EvalTestContext) -> None:
            await test.run("x")

        report = await run_all(suite_of("a", task=task), body)

        error = report["a"]
        assert isinstance(error, InfrastructureError)
        assert str(error) == "0/0 trials passed, 1 error, needs 1; ConnectionError: refused"
        cause = error.__cause__
        assert isinstance(cause, ConnectionError)
        frames = [frame for frame, _ in traceback.walk_tb(cause.__traceback__)]
        assert "task" in [frame.f_code.co_name for frame in frames]
        # The frames of core and of `concurrent.futures` are not the frames of the task.
        shown = [
            frame.f_code.co_name
            for frame in frames
            if frame.f_locals.get("__tracebackhide__") is not True
        ]
        # `body` is the frame of the user that called `run`, and `task` is the one that raised.
        assert shown == ["body", "task"]

    @asynctest
    async def test_keeps_the_exception_of_a_failed_trial_and_of_an_errored_one(self) -> None:
        async def failing(test: EvalTestContext) -> None:
            raise AssertionError("fails")

        async def throwing(test: EvalTestContext) -> None:
            raise Missing("is no infrastructure problem")

        async def erroring(test: EvalTestContext) -> None:
            raise ConnectionError("errors")

        results: list[CaseResult] = []
        for body in (failing, throwing, erroring, passes):
            suite = suite_of("a")
            with contextlib.suppress(Exception):
                await suite.cases[0].run(body)
            assert suite._run is not None
            results.extend((await suite._run._finish_once()).cases)

        failed, thrown, errored, passed = results
        assert isinstance(failed.trials[0]._original_exception, AssertionError)
        assert isinstance(thrown.trials[0]._original_exception, Missing)
        assert isinstance(errored.trials[0]._original_exception, ConnectionError)
        assert passed.trials[0]._original_exception is None
        assert [r.outcome for r in results] == ["fail", "fail", "error", "pass"]


# --- the end of a trial -----------------------------------------------------------------------


class TestTheEndOfATrial:
    @asynctest
    async def test_refuses_run_and_score_after_the_trial_ended_and_calls_nothing(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        calls: list[str] = []
        timed_out = threading.Event()
        stale: list[BaseException] = []
        finished = threading.Event()
        idle_gate: list[threading.Event] = []
        entered = asyncio.Event()
        start_trial_timeout_after(monkeypatch, entered)

        def task(text: str) -> str:
            calls.append(text)
            return text

        def body(test: EvalTestContext) -> None:
            assert test.run_from_thread("before") == "before"
            assert idle_gate[0].wait(LOOP_LIMIT_S)
            # The real trial timer starts now. This thread then waits for the test to release it.
            entered.set()
            assert timed_out.wait(LOOP_LIMIT_S)
            try:
                test.run_from_thread("after")
            except RuntimeError as error:
                stale.append(error)
            try:
                test.score_from_thread(exact, "x", "x")
            except RuntimeError as error:
                stale.append(error)
            finished.set()

        def hangs_in_the_body(test: EvalTestContext) -> None:
            body(test)

        reporter = MemoryReporter()
        suite = suite_of("a", task=task, trial_timeout_ms=1000, reporters=[reporter])

        # The body thread sets `entered` only after the loop has gone idle: `Event.set` from a
        # thread does not wake a loop that sleeps, and a helper that waits on it would sleep for
        # ever. The 0.1 s timer is real; the 30 s limit is a net that fails the test, not a bound.
        loop_idle = threading.Event()
        asyncio.get_running_loop().call_later(0.1, loop_idle.set)
        idle_gate.append(loop_idle)
        # A real 1 s timer, long enough for the thread hops of the first call on a starved core: the
        # trial must end while its thread waits.
        report = await asyncio.wait_for(run_all(suite, hangs_in_the_body), 30)
        timed_out.set()
        assert await asyncio.to_thread(finished.wait, LOOP_LIMIT_S)
        await suite.close()

        error = report["a"]
        assert isinstance(error, InfrastructureError)
        assert "TimeoutError: trial timed out after 1000 ms" in str(error)
        assert calls == ["before"]
        assert [str(e) for e in stale] == ["run: the trial has ended", "score: the trial has ended"]
        for late_call in stale:
            assert is_misuse(late_call)
            assert_frames_of_core_are_hidden(late_call)
        # Only the call that settled in its trial recorded an attachment.
        runs = [e["value"] for e in reporter.events if e["type"] == "AttachmentAdded"]
        assert runs == [{"input": "before", "output": "before"}]

    @asynctest
    async def test_a_call_from_a_thread_after_the_trial_ended_refuses_without_the_event_loop(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        stale: list[BaseException] = []
        finished = threading.Event()
        timed_out = threading.Event()
        entered = asyncio.Event()
        loop = asyncio.get_running_loop()
        start_trial_timeout_after(monkeypatch, entered)

        def body(test: EvalTestContext) -> None:
            assert test.run_from_thread("before") == "before"
            loop.call_soon_threadsafe(entered.set)
            assert timed_out.wait(LOOP_LIMIT_S)
            for call in (
                lambda: test.run_from_thread("after"),
                lambda: test.score_from_thread(exact, "x", "x"),
            ):
                try:
                    call()
                except RuntimeError as error:
                    stale.append(error)
            finished.set()

        suite = suite_of("a", task=echo, trial_timeout_ms=1000)
        await asyncio.wait_for(run_all(suite, body), 30)
        timed_out.set()
        # This blocks the event loop: a stale call that needs the loop could not finish. The wait
        # is only a net; a call that refuses at once finishes long before it.
        assert finished.wait(10), "a stale call waited for the event loop"
        await suite.close()

        assert [str(e) for e in stale] == ["run: the trial has ended", "score: the trial has ended"]

    @asynctest
    async def test_cancels_the_call_of_the_task_that_still_runs_when_the_trial_ends(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        cancelled = asyncio.Event()
        started = asyncio.Event()

        async def task(text: str) -> str:
            started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                raise
            return text

        async def body(test: EvalTestContext) -> None:
            await test.run("x")

        suite = suite_of("a", task=task, trial_timeout_ms=50)
        # The 50 ms timer starts after the task has entered, so scheduling is outside that 50 ms.
        start_trial_timeout_after(monkeypatch, started)
        report = await run_all(suite, body)

        assert isinstance(report["a"], InfrastructureError)
        assert started.is_set()
        await asyncio.wait_for(cancelled.wait(), LOOP_LIMIT_S)
        await suite.close()

    @asynctest
    async def test_cancels_the_call_that_a_plain_body_waits_for_when_the_trial_ends(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        cancelled = asyncio.Event()
        entered = asyncio.Event()
        released = threading.Event()
        start_trial_timeout_after(monkeypatch, entered)
        ended: list[BaseException] = []
        loop = asyncio.get_running_loop()

        async def task(text: str) -> str:
            loop.call_soon_threadsafe(lambda: None)
            entered.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                raise
            return text

        def body(test: EvalTestContext) -> None:
            try:
                test.run_from_thread("x")
            except RuntimeError as error:
                ended.append(error)
            finally:
                released.set()

        suite = suite_of("a", task=task, trial_timeout_ms=1000)

        # A real 1 s timer, armed after the task has entered. The body's hop still has that 1 s.
        await run_all(suite, body)

        assert await asyncio.to_thread(released.wait, LOOP_LIMIT_S)
        await asyncio.wait_for(cancelled.wait(), LOOP_LIMIT_S)
        await suite.close()
        # The thread gets an error of core, and not the cancellation of the call.
        assert [str(error) for error in ended] == ["the trial has ended, so the call was cancelled"]
        assert is_misuse(ended[0])

    @asynctest
    async def test_a_body_that_outlives_its_trial_never_reaches_the_next_trial(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # Trial 1 is ended by a deadline the test fires after the body has entered. Trial 2 then
        # starts. The thread of trial 1 calls `run`: it must reach its own trial, which ended.
        first_thread_may_go = threading.Event()
        second_started = threading.Event()
        entered = asyncio.Event()
        expire = asyncio.Event()
        calls: list[str] = []
        late: list[BaseException] = []
        done = threading.Event()
        trials: list[int] = []
        expire_first_trial_after(monkeypatch, entered, expire)

        def task(text: str) -> str:
            calls.append(text)
            return text

        def body(test: EvalTestContext) -> None:
            trials.append(1)
            if len(trials) == 1:
                entered.set()
                expire.set()
                assert second_started.wait(LOOP_LIMIT_S)
                assert first_thread_may_go.wait(LOOP_LIMIT_S)
                try:
                    test.run_from_thread("from trial 1")
                except RuntimeError as error:
                    late.append(error)
                done.set()
            else:
                second_started.set()
                test.run_from_thread("from trial 2")
                first_thread_may_go.set()
                assert done.wait(LOOP_LIMIT_S)

        reporter = MemoryReporter()
        suite = suite_of(
            "a",
            task=task,
            trials=1,
            error_retries=1,
            trial_timeout_ms=1000,
            reporters=[reporter],
        )

        await run_all(suite, body)
        await suite.close()

        assert await asyncio.to_thread(done.wait, LOOP_LIMIT_S)
        assert calls == ["from trial 2"]
        assert [str(e) for e in late] == ["run: the trial has ended"]

    @asynctest
    async def test_a_score_that_has_not_settled_when_the_trial_ends_is_cancelled(self) -> None:
        cancelled = asyncio.Event()
        problems = loop_problems()
        scoring: list[asyncio.Task[Any] | None] = []

        @scorer(name="slow", version="1")
        async def slow(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
            scoring.append(asyncio.current_task())
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                raise
            return ScoreValue(1.0, passed=True)

        async def body(test: EvalTestContext) -> None:
            test.score(slow, "x")  # type: ignore[unused-coroutine]
            await asyncio.sleep(0)  # The scorer starts, and the body returns without awaiting it.

        report = await run_all(suite_of("a"), body)

        error = report["a"]
        assert type(error) is TypeError
        assert is_misuse(error)
        assert str(error).endswith("TypeError: score() was not awaited")
        await asyncio.wait_for(cancelled.wait(), LOOP_LIMIT_S)
        await asyncio.sleep(0)
        # The task of the scorer ended as a cancelled task, and the loop has nothing to report.
        (task,) = scoring
        assert task is not None
        assert task.cancelled()
        scoring.clear()
        del report, error, task
        gc.collect()
        assert problems == []

    @asynctest
    async def test_a_score_that_fails_after_the_end_of_its_trial_is_no_problem_of_the_loop(
        self,
    ) -> None:
        problems = loop_problems()
        release = asyncio.Event()
        ignored = asyncio.Event()

        @scorer(name="stubborn", version="1")
        async def stubborn(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                ignored.set()  # The trial ended, and the scorer goes on.
            await release.wait()
            raise ConnectionError("the judge cannot be reached")

        async def body(test: EvalTestContext) -> None:
            test.score(stubborn, "x")  # type: ignore[unused-coroutine]
            await asyncio.sleep(0)  # The scorer starts, and the body returns without awaiting it.

        report = await run_all(suite_of("a"), body)
        await asyncio.wait_for(ignored.wait(), LOOP_LIMIT_S)
        release.set()
        for _ in range(3):
            await asyncio.sleep(0)
        del report
        gc.collect()

        # The scorer failed after its trial ended, and nobody reads its error.
        assert problems == []


class TestACallThatTheBodyDoesNotAwait:
    """`run` and `score` are awaitables: a body that forgets the `await` checked nothing."""

    @asynctest
    async def test_a_run_that_nobody_awaits_ends_the_trial_in_error_and_never_calls_the_task(
        self,
    ) -> None:
        calls: list[str] = []

        def task(text: str) -> str:
            calls.append(text)
            return text

        async def body(test: EvalTestContext) -> None:
            test.run("x")  # type: ignore[unused-coroutine]

        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            report = await run_all(suite_of("a", task=task), body)
            error = report["a"]
            assert type(error) is TypeError
            assert is_misuse(error)
            assert str(error) == (
                "0/0 trials passed, 1 error, needs 1; TypeError: run() was not awaited"
            )
            assert calls == []
            # The coroutine that nobody awaited must be closed, and not left for the garbage
            # collector to warn about. The error holds the frame of the call, so let it go first.
            del report, error
            gc.collect()
        assert [str(w.message) for w in caught if "never awaited" in str(w.message)] == []

    @asynctest
    async def test_an_assertion_on_the_coroutine_is_an_error_and_not_a_failure(self) -> None:
        reporter = MemoryReporter()

        async def body(test: EvalTestContext) -> None:
            assert test.run("x") == "x"  # type: ignore[comparison-overlap]

        suite = suite_of("a", reporters=[reporter])
        report = await run_all(suite, body)
        await suite.close()

        assert is_misuse(report["a"])
        assert case_of(reporter, "a")["outcome"] == "error"
        assert case_of(reporter, "a")["reason"] == "TypeError: run() was not awaited"

    @asynctest
    async def test_a_body_that_raises_another_error_after_the_call_gets_the_same_error(
        self,
    ) -> None:
        # The error is often the result of the missing `await`: the coroutine has no `["label"]`.
        async def body(test: EvalTestContext) -> None:
            test.run("x")["label"]  # type: ignore[index]

        report = await run_all(suite_of("a"), body)

        assert str(report["a"]).endswith("TypeError: run() was not awaited")

    @asynctest
    async def test_a_call_that_nobody_awaited_wins_over_a_skip(self) -> None:
        async def body(test: EvalTestContext) -> None:
            test.run("x")  # type: ignore[unused-coroutine]
            test.skip("no account")

        report = await run_all(suite_of("a"), body)

        assert str(report["a"]).endswith("TypeError: run() was not awaited")

    @asynctest
    async def test_the_error_points_at_the_line_of_the_call_in_the_body(self) -> None:
        async def body(test: EvalTestContext) -> None:
            forgotten = test.run("x")  # the line that forgot the await
            assert forgotten is not None

        report = await run_all(suite_of("a"), body)

        error = report["a"]
        assert isinstance(error, Exception)
        lines = "".join(traceback.format_exception(error))
        assert "forgotten = test.run" in lines
        assert_frames_of_core_are_hidden(error)

    @asynctest
    async def test_a_score_that_nobody_awaits_points_at_its_line_too(self) -> None:
        async def body(test: EvalTestContext) -> None:
            test.score(exact, "x", "x")  # type: ignore[unused-coroutine]  # forgot the await

        report = await run_all(suite_of("a"), body)

        error = report["a"]
        assert isinstance(error, Exception)
        assert str(error).endswith("TypeError: score() was not awaited")
        assert "test.score(exact" in "".join(traceback.format_exception(error))

    @asynctest
    async def test_a_call_that_is_still_running_when_the_body_returns_is_cancelled(self) -> None:
        cancelled = asyncio.Event()

        async def task(text: str) -> str:
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                raise
            return text

        async def body(test: EvalTestContext) -> None:
            pending = asyncio.ensure_future(test.run("x"))
            await asyncio.sleep(0)  # The task starts, and the body returns without awaiting it.
            assert not pending.done()

        report = await run_all(suite_of("a", task=task), body)

        assert str(report["a"]).endswith("TypeError: run() was not awaited")
        await asyncio.wait_for(cancelled.wait(), LOOP_LIMIT_S)

    @asynctest
    async def test_a_call_in_a_task_of_its_own_that_the_body_awaits_is_fine(self) -> None:
        outputs: list[Any] = []

        async def body(test: EvalTestContext) -> None:
            first = asyncio.ensure_future(test.run("a"))
            outputs.extend(await asyncio.gather(test.run("b"), test.run("c")))
            outputs.append(await first)

        report = await run_all(suite_of("a"), body)

        assert report["a"] == TestReport("pass")
        assert outputs == ["b", "c", "a"]

    @asynctest
    async def test_a_call_that_nobody_awaits_is_found_in_a_later_trial_too(self) -> None:
        reporter = MemoryReporter()
        trials: list[int] = []

        async def body(test: EvalTestContext) -> None:
            trials.append(1)
            if len(trials) == 1:
                test.run("x")  # type: ignore[unused-coroutine]
            else:
                await test.run("x")

        suite = suite_of("a", trials=1, error_retries=1, reporters=[reporter])
        report = await run_all(suite, body)
        await suite.close()

        assert report["a"] == TestReport("pass")
        outcomes = [e["outcome"] for e in reporter.events if e["type"] == "TrialCompleted"]
        assert outcomes == ["error", "pass"]

    @asynctest
    async def test_a_run_with_an_input_that_is_not_json_raises_when_it_is_awaited(self) -> None:
        raised: list[BaseException] = []

        async def body(test: EvalTestContext) -> None:
            try:
                await test.run(float("nan"))
            except TypeError as error:
                raised.append(error)

        report = await run_all(suite_of("a"), body)

        assert [str(e) for e in raised] == ["run: the input must be JSON: NaN is not valid JSON"]
        # The body caught the error, and the trial still ends in `error`.
        assert is_misuse(report["a"])

    @asynctest
    async def test_a_run_with_an_input_that_is_not_json_and_that_nobody_awaits_is_not_awaited(
        self,
    ) -> None:
        async def body(test: EvalTestContext) -> None:
            test.run(float("nan"))  # type: ignore[unused-coroutine]

        report = await run_all(suite_of("a"), body)

        assert str(report["a"]).endswith("TypeError: run() was not awaited")

    @asynctest
    async def test_a_call_that_nobody_awaited_wins_over_the_problem_of_another_call(self) -> None:
        async def body(test: EvalTestContext) -> None:
            test.run("x")  # type: ignore[unused-coroutine]
            with contextlib.suppress(TypeError):
                test.score(object(), "x")  # type: ignore[arg-type, unused-coroutine]

        report = await run_all(suite_of("a"), body)

        assert str(report["a"]).endswith("TypeError: run() was not awaited")

    @asynctest
    async def test_a_plain_body_that_calls_run_or_score_gets_a_message_for_the_others(
        self,
    ) -> None:
        refused: list[str] = []

        def body(test: EvalTestContext) -> None:
            for call in (lambda: test.run("x"), lambda: test.score(exact, "x", "x")):
                try:
                    call()
                except RuntimeError as error:
                    refused.append(str(error))

        report = await run_all(suite_of("a"), body)

        assert len(refused) == 2
        assert "run_from_thread()" in refused[0]
        assert "score_from_thread()" in refused[1]
        assert is_misuse(report["a"])


# --- the calls of a trial, and what leaves the body -------------------------------------------


class TestTheCallsOfATrial:
    """What `run` and `score` keep while their trial lasts, and what they do after it ended."""

    @asynctest
    async def test_does_not_keep_a_call_that_ended_in_a_task_of_its_own(self) -> None:
        seen: list[weakref.ref[asyncio.Task[Any]]] = []
        kept: list[bool] = []

        async def body(test: EvalTestContext) -> None:
            call = asyncio.ensure_future(test.run("x"))
            seen.append(weakref.ref(call))
            await call
            del call
            await asyncio.sleep(0)
            gc.collect()
            kept.append(seen[0]() is not None)

        assert (await run_all(suite_of("a"), body))["a"] == TestReport("pass")
        assert kept == [False]

    @asynctest
    async def test_a_call_in_a_task_of_its_own_that_would_start_after_the_trial_ended_calls_nothing(
        self,
    ) -> None:
        calls: list[str] = []
        contexts: list[TrialContext] = []

        def task(text: str, ctx: TrialContext) -> str:
            calls.append(text)
            contexts.append(ctx)
            return text

        async def body(test: EvalTestContext) -> None:
            await test.run("first")
            # The task of this call starts in the next turn of the loop. The trial ends before.
            late = asyncio.ensure_future(test.run("late"))
            contexts[0]._end()
            with contextlib.suppress(Exception):
                await late

        await run_all(suite_of("a", task=task), body)

        assert calls == ["first"]

    @asynctest
    async def test_releases_a_thread_that_waits_for_a_call_that_the_loop_has_not_started(
        self,
    ) -> None:
        # A test of the context without the runner. The loop is blocked while the thread puts its
        # call on it, so that the trial ends before the loop starts the call.
        added = threading.Event()

        class Watched(set[concurrent.futures.Future[Any]]):
            def add(self, element: concurrent.futures.Future[Any]) -> None:
                super().add(element)
                added.set()

        calls: list[str] = []

        def task(text: str) -> str:
            calls.append(text)
            return text

        ctx = TrialContext("a", 1, lambda name, value: None)
        program = BodyProgram(
            case=EvalCase(id="a", input=None),
            body=passes,
            task=task,
            task_takes_context=False,
            assertion_errors=(AssertionError,),
        )
        test = EvalTestContext(program, ctx)
        test._blocking = Watched()
        errors: list[BaseException] = []

        def waits() -> None:
            try:
                test.run_from_thread("x")
            except RuntimeError as error:
                errors.append(error)

        thread = threading.Thread(target=waits, daemon=True)
        thread.start()
        assert added.wait(LOOP_LIMIT_S)
        ctx._end()
        await asyncio.to_thread(thread.join, LOOP_LIMIT_S)

        assert [str(error) for error in errors] == [
            "the trial has ended, so the call was cancelled"
        ]
        assert calls == []

    @asynctest
    async def test_does_not_keep_a_call_that_a_thread_waited_for(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        real = asyncio.run_coroutine_threadsafe
        futures: list[weakref.ref[concurrent.futures.Future[Any]]] = []

        def recording(
            coroutine: Coroutine[Any, Any, Any], loop: asyncio.AbstractEventLoop
        ) -> concurrent.futures.Future[Any]:
            future = real(coroutine, loop)
            futures.append(weakref.ref(future))
            return future

        monkeypatch.setattr(asyncio, "run_coroutine_threadsafe", recording)
        kept: list[bool] = []

        def body(test: EvalTestContext) -> None:
            test.run_from_thread("first")
            # The first call is long over: the loop has ended all that it did for it.
            test.run_from_thread("second")
            gc.collect()
            kept.append(futures[0]() is not None)

        assert (await run_all(suite_of("a"), body))["a"] == TestReport("pass")
        assert kept == [False]

    @asynctest
    async def test_gives_a_thread_the_error_of_its_call_without_frames_of_concurrent_futures(
        self,
    ) -> None:
        def task(text: str) -> str:
            raise Missing(text)

        seen: list[BaseException] = []

        def body(test: EvalTestContext) -> None:
            try:
                test.run_from_thread("x")
            except Missing as error:
                seen.append(error)

        await run_all(suite_of("a", task=task), body)

        (error,) = seen
        files = [Path(frame.filename) for frame in traceback.extract_tb(error.__traceback__)]
        assert files
        assert [file for file in files if "concurrent" in file.parts] == []


class TestWhatLeavesTheBody:
    @asynctest
    async def test_a_body_that_raises_a_cancellation_ends_the_trial_in_error(self) -> None:
        async def body(test: EvalTestContext) -> None:
            raise asyncio.CancelledError

        reporter = MemoryReporter()
        suite = suite_of("a", reporters=[reporter])
        report = await run_all(suite, body)
        await suite.close()

        assert isinstance(report["a"], InfrastructureError)
        assert case_of(reporter, "a")["reason"] == (
            "CancelledError: the task or a scorer was cancelled"
        )

    @pytest.mark.parametrize("stop", [KeyboardInterrupt, SystemExit])
    def test_a_keyboard_interrupt_or_a_system_exit_of_a_body_stops_the_run(
        self, stop: type[BaseException]
    ) -> None:
        async def body(test: EvalTestContext) -> None:
            raise stop

        async def main() -> None:
            await run_all(suite_of("a"), body)

        # It is no failing test: the person who pressed Ctrl+C wants the run to stop.
        with pytest.raises(stop):
            asyncio.run(main())

    @pytest.mark.parametrize("stop", [KeyboardInterrupt, SystemExit])
    def test_a_keyboard_interrupt_or_a_system_exit_of_a_scorer_stops_the_run(
        self, stop: type[BaseException]
    ) -> None:
        @scorer(name="stops", version="1")
        def stops(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
            raise stop

        async def body(test: EvalTestContext) -> None:
            await test.score(stops, "x")

        async def main() -> None:
            await run_all(suite_of("a"), body)

        with pytest.raises(stop):
            asyncio.run(main())


class TestTheInputOfRun:
    @pytest.mark.parametrize(("levels", "accepted"), [(498, True), (499, False)])
    @asynctest
    async def test_takes_an_input_as_deep_as_the_event_of_its_attachment_can_hold(
        self, levels: int, *, accepted: bool
    ) -> None:
        async def body(test: EvalTestContext) -> None:
            await test.run(nested(levels, "arrays"))

        report = await run_all(suite_of("a"), body)

        # The event and its value hold the input, so the input has two levels fewer.
        if accepted:
            assert report["a"] == TestReport("pass")
        else:
            error = report["a"]
            assert type(error) is TypeError
            assert str(error).endswith(
                "TypeError: run: the input must be JSON: nested deeper than 500 levels"
            )

    @asynctest
    async def test_refuses_an_input_that_has_a_lone_surrogate_because_it_cannot_be_hashed(
        self,
    ) -> None:
        async def body(test: EvalTestContext) -> None:
            await test.run("half of an emoji: \ud83d")

        report = await run_all(suite_of("a"), body)

        error = report["a"]
        assert type(error) is TypeError
        assert str(error).endswith(
            "TypeError: run: the input must be JSON: a string has a lone surrogate"
        )


# --- the frames of core ------------------------------------------------------------------------


async def _wrong_input(test: EvalTestContext) -> None:
    await test.run(object())


async def _wrong_scorer(test: EvalTestContext) -> None:
    bad: Any = object()
    test.score(bad, "x")  # type: ignore[unused-coroutine]


async def _score_that_does_not_pass(test: EvalTestContext) -> None:
    await test.score(exact, "x", "y")


def _run_in_a_thread(test: EvalTestContext) -> None:
    test.run("x")  # type: ignore[unused-coroutine]


async def _run_from_thread_on_the_loop(test: EvalTestContext) -> None:
    test.run_from_thread("x")


def _score_that_does_not_pass_in_a_thread(test: EvalTestContext) -> None:
    test.score_from_thread(exact, "x", "y")


def _run_in_a_thread_for_a_task_that_raises(test: EvalTestContext) -> None:
    test.run_from_thread("x")


def _raises(text: str) -> str:
    raise Missing(text)


# The name of a way to fail, the body that fails that way, and the task that the eval has.
_HIDDEN_FRAMES: dict[str, tuple[Body, Callable[[str], str]]] = {
    "an input that is not JSON": (_wrong_input, echo),
    "a scorer that is not valid": (_wrong_scorer, echo),
    "a score that does not pass": (_score_that_does_not_pass, echo),
    "run on the thread of a plain body": (_run_in_a_thread, echo),
    "run_from_thread on the loop": (_run_from_thread_on_the_loop, echo),
    "a score that does not pass in a plain body": (_score_that_does_not_pass_in_a_thread, echo),
    "a task that raises, called from a plain body": (
        _run_in_a_thread_for_a_task_that_raises,
        _raises,
    ),
}


class TestTheFramesOfCoreAreHidden:
    """A runner shows the traceback of a failed test without the frames that set
    `__tracebackhide__`, so the traceback has the lines of the test and none of core."""

    @pytest.mark.parametrize("name", list(_HIDDEN_FRAMES))
    @asynctest
    async def test_hides_every_frame_of_core_in_the_error_of_a_test(self, name: str) -> None:
        body, task = _HIDDEN_FRAMES[name]

        report = await run_all(suite_of("a", task=task), body)

        error = report["a"]
        assert isinstance(error, Exception)
        assert_frames_of_core_are_hidden(error)

    @asynctest
    async def test_hides_every_frame_of_core_in_the_error_of_another_input_in_a_later_trial(
        self,
    ) -> None:
        trials: list[int] = []

        async def body(test: EvalTestContext) -> None:
            trials.append(1)
            await test.run(f"input of trial {len(trials)}")

        report = await run_all(suite_of("a", trials=2, early_stop=False), body)

        error = report["a"]
        assert isinstance(error, Exception)
        assert str(error).endswith(
            "TypeError: a case has one input: trial 2 called run with another input than trial 1"
        )
        assert_frames_of_core_are_hidden(error)

    def test_does_not_hide_a_frame_that_cannot_be_read_and_does_not_raise(self) -> None:
        class Unreadable:
            f_globals: dict[str, Any] = {}  # noqa: RUF012 - read only

            @property
            def f_locals(self) -> dict[str, Any]:
                raise RuntimeError("the locals of this frame cannot be read")

        assert _is_hidden(cast(Any, Unreadable())) is False


def test_the_context_has_the_documented_calls() -> None:
    names = {name for name in dir(EvalTestContext) if not name.startswith("_")}

    assert names == {
        "log",
        "run",
        "score",
        "run_from_thread",
        "score_from_thread",
        "skip",
        "span",
        "spans",
        "task",
    }
    # `run` makes the coroutine of its call itself, so that it can take the input at once.
    assert not inspect.iscoroutinefunction(EvalTestContext.run)
    assert not inspect.iscoroutinefunction(EvalTestContext.score)
    assert isinstance(EvalTest, type)
