"""The test form with pytest-asyncio: an `async def` test of an eval is still a case.

pytest-asyncio replaces the item of each coroutine function that it runs (`Coroutine` is a
subclass of `pytest.Function`), and it wraps the function of the item when the test runs. The plugin
of trialkit must find these items, and it must call the function that pytest collected. Each test
runs a small module in a session of its own, and that session loads pytest-asyncio by its entry
point, as the session of a user does. The other tests of this package run without it (see
`conftest.py`).
"""

from __future__ import annotations

import textwrap

import pytest

from python.pytest.tests.support import assert_case_outcomes, read_run, verbose

pytest.importorskip("pytest_asyncio")


# The start of each test module of this file.
HEADER = """
import asyncio
import pytest
import pytest_asyncio

from trialkit.core import ScoreValue, jsonl_file, rate, scorer
from trialkit.pytest import describe_eval

RECORD = jsonl_file(dir="results")
CALLS = []


# The tests call the fixtures `eval_run` and `eval_score` by these short names.
@pytest.fixture
def run(eval_run):
    return eval_run


@pytest.fixture
def score(eval_score):
    return eval_score


@scorer(name="exact", version="1")
def exact(case, output, ctx):
    passed = output == case.expected
    return ScoreValue(1.0 if passed else 0.0, passed, f"expected {case.expected!r}, got {output!r}")


async def upper(text):
    CALLS.append(text)
    return text.upper()
"""

AUTO_MODE = "[pytest]\nasyncio_mode = auto\nasyncio_default_fixture_loop_scope = function\n"
STRICT_MODE = "[pytest]\nasyncio_mode = strict\nasyncio_default_fixture_loop_scope = function\n"

MODULE = """
    pytestmark = describe_eval("upper", task=upper, trials=2, reporters=[RECORD])

    async def test_async(run, score):
        output = await run("a")
        assert (await score(exact, output, "A")).passed

    def test_sync(run):
        assert run("b") == "B"
"""


@pytest.fixture(autouse=True)
def _asyncio_in_the_runs(pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch) -> None:
    """Lets the runs of these tests load pytest-asyncio: `conftest.py` blocks it by default.

    The cache stays blocked (issue #62). The fixture asks for `pytester` first, because that
    fixture sets the variable.
    """
    monkeypatch.setenv("PYTEST_ADDOPTS", "-p no:cacheprovider")


def run_asyncio(pytester: pytest.Pytester, ini: str, source: str, *args: str) -> pytest.RunResult:
    """Writes `test_demo.py` and the settings of pytest-asyncio, and runs pytest."""
    pytester.makeconftest(
        'def pytest_configure(config):\n    assert config.pluginmanager.hasplugin("asyncio")\n'
    )
    pytester.makeini(ini)
    pytester.makepyfile(test_demo=HEADER + textwrap.dedent(source))
    return pytester.runpytest(*args)


def test_an_async_test_is_a_case_in_auto_mode(pytester: pytest.Pytester) -> None:
    result = run_asyncio(pytester, AUTO_MODE, MODULE, "-v")

    result.assert_outcomes(passed=2)
    assert_case_outcomes(pytester, {"test_async": "pass", "test_sync": "pass"})
    # The README promises trial counts in verbose output.
    result.stdout.re_match_lines(
        [
            verbose("test_async", "PASSED (2/2 trials passed)"),
            verbose("test_sync", "PASSED (2/2 trials passed)"),
        ]
    )
    run = read_run(pytester)
    assert [e["caseId"] for e in run.of_type("CaseCompleted")] == ["test_async", "test_sync"]
    assert run.summary["ok"] is True


def test_an_async_test_is_a_case_in_strict_mode_with_the_asyncio_mark_on_the_module(
    pytester: pytest.Pytester,
) -> None:
    source = MODULE.replace(
        'pytestmark = describe_eval("upper", task=upper, trials=2, reporters=[RECORD])',
        'pytestmark = [describe_eval("upper", task=upper, trials=2, reporters=[RECORD]),'
        " pytest.mark.asyncio]",
    )

    result = run_asyncio(pytester, STRICT_MODE, source, "-v")

    # The mark is on the `def` test too, and pytest-asyncio warns about that. It is no problem here.
    result.assert_outcomes(passed=2, warnings=1)
    # The README promises trial counts in verbose output.
    result.stdout.re_match_lines(
        [
            verbose("test_async", "PASSED (2/2 trials passed)"),
            verbose("test_sync", "PASSED (2/2 trials passed)"),
        ]
    )
    assert_case_outcomes(pytester, {"test_async": "pass", "test_sync": "pass"})


def test_an_async_test_with_its_own_asyncio_mark_is_a_case_in_strict_mode(
    pytester: pytest.Pytester,
) -> None:
    result = run_asyncio(
        pytester,
        STRICT_MODE,
        """
        pytestmark = describe_eval("upper", task=upper, reporters=[RECORD])

        @pytest.mark.asyncio
        async def test_marked(run):
            assert await run("a") == "A"

        async def test_not_marked(run):
            assert await run("b") == "B"
        """,
        "-v",
    )

    # pytest-asyncio does not touch the test without the mark, and the plugin runs it as before.
    result.assert_outcomes(passed=2)
    assert [e["caseId"] for e in read_run(pytester).of_type("CaseCompleted")] == [
        "test_marked",
        "test_not_marked",
    ]


def test_the_methods_of_a_marked_class_are_cases_in_auto_mode(pytester: pytest.Pytester) -> None:
    result = run_asyncio(
        pytester,
        AUTO_MODE,
        """
        @describe_eval("upper", task=upper, reporters=[RECORD])
        class TestUpper:
            async def test_async(self, run):
                assert await run("a") == "A"

            def test_sync(self, run):
                assert run("b") == "B"
        """,
        "-v",
    )

    result.assert_outcomes(passed=2)
    assert [e["caseId"] for e in read_run(pytester).of_type("CaseCompleted")] == [
        "test_async",
        "test_sync",
    ]


def test_a_failed_async_test_fails_with_the_counts_and_its_body_runs_once_for_each_trial(
    pytester: pytest.Pytester,
) -> None:
    result = run_asyncio(
        pytester,
        AUTO_MODE,
        """
        pytestmark = describe_eval(
            "upper", task=upper, trials=3, early_stop=False, reporters=[RECORD]
        )

        async def test_wrong(run):
            assert await run("a") == "wrong"

        def test_the_body_ran_once_for_each_trial():
            assert CALLS == ["a", "a", "a"]
        """,
    )

    result.assert_outcomes(passed=1, failed=1)
    assert_case_outcomes(
        pytester, {"test_wrong": "fail", "test_the_body_ran_once_for_each_trial": "pass"}
    )
    case = read_run(pytester).case("test_wrong")
    assert (case["passes"], case["failures"]) == (0, 3)


def test_an_async_fixture_of_pytest_asyncio_gives_its_value_to_the_body(
    pytester: pytest.Pytester,
) -> None:
    result = run_asyncio(
        pytester,
        AUTO_MODE,
        """
        pytestmark = describe_eval("upper", task=upper, reporters=[RECORD])

        @pytest_asyncio.fixture
        async def suffix():
            return "!"

        async def test_async(run, suffix):
            assert await run("a" + suffix) == "A!"
        """,
    )

    result.assert_outcomes(passed=1)


def test_a_value_that_belongs_to_the_loop_of_an_async_fixture_fails_in_the_body(
    pytester: pytest.Pytester,
) -> None:
    result = run_asyncio(
        pytester,
        AUTO_MODE,
        """
        pytestmark = describe_eval("upper", task=upper, reporters=[RECORD])

        @pytest_asyncio.fixture
        async def pending():
            return asyncio.get_running_loop().create_future()

        async def test_wait(run, pending):
            await asyncio.wait_for(pending, 0.01)
        """,
    )

    result.assert_outcomes(failed=1)
    # CPython words this differently by version ("attached to a different loop", "belongs to
    # a different loop"): assert our prefix and the common phrase only.
    reason = read_run(pytester).case("test_wait")["reason"]
    assert reason.startswith("0 of 1 trials passed, needs 1;")
    assert "different loop" in reason


def test_the_set_checks_of_an_eval_with_async_tests_run_in_auto_mode(
    pytester: pytest.Pytester,
) -> None:
    result = run_asyncio(
        pytester,
        AUTO_MODE,
        """
        pytestmark = describe_eval(
            "upper", task=upper, checks=[rate("all pass").at_least(1)], reporters=[RECORD]
        )

        async def test_async(run):
            assert await run("a") == "A"
        """,
        "-v",
    )

    result.assert_outcomes(passed=2)
    assert [e["outcome"] for e in read_run(pytester).of_type("CheckCompleted")] == ["pass"]
