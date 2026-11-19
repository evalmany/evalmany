"""The order of the tests, and a plugin that runs a test again."""

from __future__ import annotations

import textwrap

import pytest

from pytest_trialkit._runs import Declaration, SuiteRun
from python.pytest.tests.support import (
    declare,
    exact,
    joined,
    read_run,
    read_runs,
    run_module,
    verbose,
    write_module,
)
from trialkit.core import Dataset, EvalCase, EvalDefinition, TrialContext, rate

# What a plugin for a random order does: it changes the order in `pytest_collection_modifyitems`.
# This one puts the `set checks` tests first. Python sorts stable, so the other tests keep their
# order.
REORDER = """
    def pytest_collection_modifyitems(items):
        items.sort(key=lambda item: "set checks" not in item.name)
"""

# A plugin that changes the order after the plugin of trialkit has kept `set checks` last. Of two
# wrappers with one priority, the one that registers later finishes later. The plugin of trialkit
# registers in `pytest_configure`, and this plugin in `pytest_sessionstart`, which runs after it.
REORDER_LAST = """
    import pytest

    class ReorderLast:
        @pytest.hookimpl(wrapper=True, tryfirst=True)
        def pytest_collection_modifyitems(self, items):
            result = yield
            items.sort(key=lambda item: "set checks" not in item.name)
            return result

    def pytest_sessionstart(session):
        session.config.pluginmanager.register(ReorderLast(), "reorder-last")
"""

# A plugin that `-p` loads before the entry point of trialkit. It registers its wrapper in
# `pytest_configure`, as a plugin for a random order may do. The plugin of trialkit must register
# its own wrapper after it: of two wrappers with one priority, the later one has the last word.
REORDER_IN_CONFIGURE = """
    import pytest

    class Reorder:
        @pytest.hookimpl(wrapper=True, tryfirst=True)
        def pytest_collection_modifyitems(self, items):
            result = yield
            items.sort(key=lambda item: "set checks" not in item.name)
            return result

    def pytest_configure(config):
        config.pluginmanager.register(Reorder(), "reorder-in-configure")
"""

# What `pytest-rerunfailures` does: it runs the protocol of a test again while the test fails. This
# conftest keeps each attempt in a file, and reports only the last one.
RERUN_FAILED_TESTS = """
    import pytest
    from _pytest.runner import runtestprotocol

    RERUNS = 2

    @pytest.hookimpl(tryfirst=True)
    def pytest_runtest_protocol(item, nextitem):
        item.ihook.pytest_runtest_logstart(nodeid=item.nodeid, location=item.location)
        for attempt in range(RERUNS + 1):
            with open("attempts.txt", "a") as file:
                file.write(item.name + "\\n")
            reports = runtestprotocol(item, nextitem=nextitem, log=False)
            if attempt == RERUNS or not any(report.failed for report in reports):
                break
        for report in reports:
            item.ihook.pytest_runtest_logreport(report=report)
        item.ihook.pytest_runtest_logfinish(nodeid=item.nodeid, location=item.location)
        return True
"""

ONE_FAILING_CASE = """
    definition = define(
        case("one"),
        case("two", input="wrong"),
        case("three"),
        checks=[rate("all pass").at_least(1)],
    )
    test_ordered = eval_suite(definition, reporters=[RECORD])
"""


def test_set_checks_runs_after_the_cases_when_a_plugin_puts_it_first(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(pytester, ONE_FAILING_CASE, "-v", conftest=REORDER)

    # The plugin put `set checks` first. The plugin of trialkit moved it to the end.
    result.assert_outcomes(passed=2, failed=2)
    assert "ran after" not in result.stdout.str()
    result.stdout.re_match_lines(
        [
            verbose("test_ordered[one]", "PASSED"),
            verbose("test_ordered[two]", "FAILED"),
            verbose("test_ordered[three]", "PASSED"),
            verbose("test_ordered[set checks]", "FAILED"),
        ]
    )
    run = read_run(pytester)
    assert run.types[-2:] == ["CheckCompleted", "RunCompleted"]
    assert run.of_type("CheckCompleted")[0]["reason"].startswith("2/3 cases passed")


def test_set_checks_runs_after_the_cases_when_an_earlier_plugin_reorders_in_its_configure_hook(
    pytester: pytest.Pytester,
) -> None:
    pytester.makepyfile(reorder_in_configure=textwrap.dedent(REORDER_IN_CONFIGURE))
    pytester.syspathinsert()
    write_module(pytester, ONE_FAILING_CASE)

    result = pytester.runpytest("-p", "reorder_in_configure", "-v")

    result.assert_outcomes(passed=2, failed=2)
    assert "ran after" not in result.stdout.str()
    result.stdout.re_match_lines(
        [
            verbose("test_ordered[one]", "PASSED"),
            verbose("test_ordered[two]", "FAILED"),
            verbose("test_ordered[three]", "PASSED"),
            verbose("test_ordered[set checks]", "FAILED"),
        ]
    )


@pytest.mark.usefixtures("keep_pytest_cache")
def test_failed_first_runs_the_failed_tests_first_and_still_ends_with_set_checks(
    pytester: pytest.Pytester,
) -> None:
    # The first run fails `two` and `set checks`. `--ff` then runs the failed tests first.
    run_module(pytester, ONE_FAILING_CASE)

    result = pytester.runpytest("--ff", "-v")

    result.assert_outcomes(passed=2, failed=2)
    assert "ran after" not in result.stdout.str()
    result.stdout.re_match_lines(
        [
            verbose("test_ordered[two]", "FAILED"),
            verbose("test_ordered[one]", "PASSED"),
            verbose("test_ordered[three]", "PASSED"),
            verbose("test_ordered[set checks]", "FAILED"),
        ]
    )


@pytest.mark.usefixtures("keep_pytest_cache")
def test_last_failed_runs_only_the_failed_tests_and_set_checks_skips_as_partial(
    pytester: pytest.Pytester,
) -> None:
    run_module(pytester, ONE_FAILING_CASE)

    result = pytester.runpytest("--lf", "-v", "-rs")

    # `one` and `three` are not selected, so the check over all cases is partial.
    result.assert_outcomes(failed=1, skipped=1)
    result.stdout.re_match_lines(
        [verbose("test_ordered[two]", "FAILED"), verbose("test_ordered[set checks]", "SKIPPED")]
    )
    checks = [event for run in read_runs(pytester) for event in run.of_type("CheckCompleted")]
    assert any(
        (check["outcome"], check.get("reason")) == ("skip", "partial: 1 of 3 cases ran")
        for check in checks
    )


def test_it_moves_only_the_set_checks_tests_and_keeps_the_order_of_the_other_tests(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        first = define(case("a1"), case("a2"), name="first", checks=[rate("all pass").at_least(1)])
        second = define(case("b1"), name="second", checks=[rate("all pass").at_least(1)])
        test_first = eval_suite(first)
        test_second = eval_suite(second)

        def test_plain():
            pass
        """,
        "--collect-only",
        "-q",
        # This reverses all the tests, as an order that a plugin chose.
        conftest="""
        def pytest_collection_modifyitems(items):
            items.reverse()
        """,
    )

    assert [line for line in result.outlines if line.startswith("test_demo.py::")] == [
        "test_demo.py::test_plain",
        # `second` came first. Its `set checks` test moved after its last case.
        "test_demo.py::test_second[b1]",
        "test_demo.py::test_second[set checks]",
        # `first` is next, with its cases in the reverse order that the plugin gave them.
        "test_demo.py::test_first[a2]",
        "test_demo.py::test_first[a1]",
        "test_demo.py::test_first[set checks]",
    ]


def test_a_case_that_runs_after_set_checks_fails_and_says_why(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        """
        definition = define(case("one"), case("two"), checks=[rate("all pass").at_least(1)])
        test_ordered = eval_suite(definition, reporters=[RECORD])
        """,
        "-v",
        conftest=REORDER_LAST,
    )

    # A plugin put `set checks` first after the plugin of trialkit made the order right. `set
    # checks` ran first, and ended the run. It had no case to check, so it skipped.
    result.assert_outcomes(failed=2, skipped=1)
    # The README says a case run after set checks fails; this is the adapter's order diagnostic.
    result.stdout.fnmatch_lines(
        [
            'E*RuntimeError: demo > one ran after "set checks", which ends the run. '
            "The tests of an eval must run in order: do not randomize or reorder them.",
            'E*RuntimeError: demo > two ran after "set checks"*',
        ]
    )
    # A case that ran too late did not run at all.
    run = read_run(pytester)
    assert run.of_type("CaseStarted") == []
    assert run.types[-1] == "RunCompleted"


def test_the_order_message_names_the_suite_with_the_name_option(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        """
        definition = define(case("one"), checks=[rate("all pass").at_least(1)])
        test_ordered = eval_suite(definition, name="triage [model a]")
        """,
        conftest=REORDER_LAST,
    )

    result.assert_outcomes(failed=1, skipped=1)
    # The adapter's order diagnostic identifies the suite by its configured name.
    result.stdout.fnmatch_lines(
        ['E*RuntimeError: triage [[]model a] > one ran after "set checks"*']
    )


def test_a_retry_of_a_failed_test_gets_the_first_result_and_runs_nothing(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        joined(
            """
            calls = []

            async def flaky(text, ctx):
                # The first call is wrong, and a call after it is right: a retry would pass.
                calls.append(text)
                return "wrong" if len(calls) == 1 else text
            """,
            """
            definition = EvalDefinition(
                name="flaky",
                dataset=Dataset(id="flaky", cases=[case("flaky-case")]),
                task=flaky,
                scorers=[exact],
                checks=[rate("all pass").at_least(1)],
            )
            test_flaky = eval_suite(definition, reporters=[RECORD])
            """,
        ),
        conftest=RERUN_FAILED_TESTS,
    )

    # Both tests failed and ran three times each, and every run reported the first result.
    result.assert_outcomes(failed=2)
    attempts = (pytester.path / "attempts.txt").read_text("utf-8").splitlines()
    assert attempts == ["test_flaky[flaky-case]"] * 3 + ["test_flaky[set checks]"] * 3
    (check,) = read_run(pytester).of_type("CheckCompleted")
    assert check["outcome"] == "fail"
    run = read_run(pytester)
    assert len(run.of_type("TrialStarted")) == 1
    assert len(run.of_type("CheckCompleted")) == 1
    assert run.case("flaky-case")["outcome"] == "fail"


def counting_declaration(calls: list[str]) -> Declaration:
    """A suite of two cases and a set check. Its task writes its input to `calls`."""

    async def task(text: str, ctx: TrialContext) -> str:
        calls.append(text)
        return text

    definition = EvalDefinition(
        name="demo",
        dataset=Dataset(
            id="demo", cases=[EvalCase(id=id, input=id, expected=id) for id in ("one", "two")]
        ),
        task=task,
        scorers=[exact],
        checks=[rate("all pass").at_least(1)],
    )
    return declare(definition)


def test_a_case_that_runs_after_set_checks_does_not_run_its_task() -> None:
    calls: list[str] = []
    run = SuiteRun(counting_declaration(calls))
    try:
        run.run_test("set checks")

        with pytest.raises(RuntimeError, match=r'demo > one ran after "set checks"') as first:
            run.run_test("one")
        # A second call, for example the retry of a plugin, gets the same error.
        with pytest.raises(RuntimeError) as second:
            run.run_test("one")

        assert second.value is first.value
        assert calls == []
    finally:
        run.close()


def test_a_case_that_ran_before_set_checks_gets_its_first_result_again_after_it() -> None:
    calls: list[str] = []
    run = SuiteRun(counting_declaration(calls))
    try:
        first = run.run_test("one")
        run.run_test("set checks")

        assert run.run_test("one") == first
        assert calls == ["one"]
    finally:
        run.close()
