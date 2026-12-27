"""`pytest-timeout`: the tests of an eval get no time limit from the plugin.

The plugin limits a whole test, and ends it in the middle of a case. With its `thread` method it
ends the whole process, so no closing step runs and the record of the run has no `RunCompleted`.
An eval has its own limit for each trial (`trial_timeout_ms`). So the evalmany plugin marks each
test of an eval `timeout(0)`, unless a mark of the user is there.

`pytest-timeout` is not a dependency of this package, so each test skips when it is missing. The
workspace dev group installs it, so CI runs them.
"""

from __future__ import annotations

import textwrap
from typing import Any

import pytest

from python.pytest.tests.support import assert_case_outcomes, read_run, write_module


def timeouts_of(items: list[pytest.Item]) -> dict[str, tuple[Any, ...] | None]:
    """The arguments of the `timeout` mark that applies to each item, or `None` for no mark."""
    marks = {item.name: item.get_closest_marker("timeout") for item in items}
    return {name: None if mark is None else mark.args for name, mark in marks.items()}


PLAIN = """
    test_triage = eval_suite(define(case("a")), reporters=[RECORD])

    def test_plain():
        pass
"""

# A hook in the conftest of a team that limits all its tests: it adds a mark to each test.
LIMIT_ALL = """
    import pytest

    def pytest_collection_modifyitems(items):
        for item in items:
            item.add_marker(pytest.mark.timeout(30))
"""


def test_each_test_of_an_eval_gets_a_timeout_of_zero_and_no_other_test_does(
    pytester: pytest.Pytester,
) -> None:
    pytest.importorskip("pytest_timeout")
    write_module(pytester, PLAIN)

    items, _ = pytester.inline_genitems()

    assert timeouts_of(items) == {"test_triage[a]": (0,), "test_plain": None}


def test_a_mark_of_the_user_on_the_suite_keeps_its_meaning(pytester: pytest.Pytester) -> None:
    pytest.importorskip("pytest_timeout")
    write_module(
        pytester,
        """
        import pytest

        test_marked = pytest.mark.timeout(600)(eval_suite(define(case("a"), name="marked")))
        test_other = eval_suite(define(case("b"), name="other"))
        """,
    )

    items, _ = pytester.inline_genitems()

    assert timeouts_of(items) == {"test_marked[a]": (600,), "test_other[b]": (0,)}


def test_a_mark_of_the_user_on_the_module_keeps_its_meaning(pytester: pytest.Pytester) -> None:
    pytest.importorskip("pytest_timeout")
    write_module(
        pytester,
        """
        import pytest

        pytestmark = pytest.mark.timeout(600)
        test_triage = eval_suite(define(case("a")))
        """,
    )

    items, _ = pytester.inline_genitems()

    assert timeouts_of(items) == {"test_triage[a]": (600,)}


def test_a_mark_that_another_hook_adds_keeps_its_meaning(pytester: pytest.Pytester) -> None:
    pytest.importorskip("pytest_timeout")
    write_module(pytester, PLAIN, conftest=LIMIT_ALL)

    items, _ = pytester.inline_genitems()

    assert timeouts_of(items) == {"test_triage[a]": (30,), "test_plain": (30,)}


# A plugin that `-p` loads before the entry point of evalmany, and limits all its tests as a team
# does. Its hook runs after the hook of the evalmany plugin, so the evalmany plugin must run last.
EARLY_LIMIT = """
    import pytest

    def pytest_collection_modifyitems(items):
        for item in items:
            item.add_marker(pytest.mark.timeout(30))
"""


def test_a_mark_that_an_earlier_plugin_adds_keeps_its_meaning(pytester: pytest.Pytester) -> None:
    pytest.importorskip("pytest_timeout")
    pytester.makepyfile(early_limit=textwrap.dedent(EARLY_LIMIT))
    pytester.syspathinsert()
    write_module(pytester, PLAIN)

    items, _ = pytester.inline_genitems("-p", "early_limit")

    assert timeouts_of(items) == {"test_triage[a]": (30,), "test_plain": (30,)}


def test_plugins_that_are_loaded_by_name_work_too_when_autoload_is_off(
    pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch
) -> None:
    pytest.importorskip("pytest_timeout")
    # pytest registers a plugin from `-p` under its module name, and one from an entry point under
    # the name of the entry point (`timeout`).
    monkeypatch.setenv("PYTEST_DISABLE_PLUGIN_AUTOLOAD", "1")
    write_module(pytester, PLAIN)

    items, _ = pytester.inline_genitems("-p", "pytest_evalmany", "-p", "pytest_timeout")

    assert timeouts_of(items) == {"test_triage[a]": (0,), "test_plain": None}


def test_a_blocked_plugin_gets_no_mark_so_that_strict_markers_does_not_fail(
    pytester: pytest.Pytester,
) -> None:
    pytest.importorskip("pytest_timeout")
    write_module(pytester, PLAIN)

    items, _ = pytester.inline_genitems("-p", "no:timeout", "--strict-markers")

    assert timeouts_of(items) == {"test_triage[a]": None, "test_plain": None}


def test_a_blocked_plugin_gets_no_mark_in_a_fresh_process_too(pytester: pytest.Pytester) -> None:
    pytest.importorskip("pytest_timeout")
    write_module(pytester, PLAIN)

    # A new process: pytest remembers the marks that earlier sessions of this process saw, so
    # `--strict-markers` in the run above would not notice a `timeout` mark that nobody registered.
    result = pytester.runpytest_subprocess(
        "-p", "no:timeout", "--strict-markers", "-q", timeout=120
    )

    assert result.ret == pytest.ExitCode.OK
    result.assert_outcomes(passed=2)
    assert_case_outcomes(pytester, {"a": "pass"})


def test_a_limit_of_the_plugin_that_the_eval_outlasts_does_not_end_the_process(
    pytester: pytest.Pytester,
) -> None:
    pytest.importorskip("pytest_timeout")
    write_module(
        pytester,
        """
        async def slow(text, ctx):
            # A real timer, because the plugin is what this test checks: the task takes longer
            # than the limit of `--timeout`, whatever the speed of the machine.
            await asyncio.sleep(0.6)
            return text

        definition = EvalDefinition(
            name="slow",
            dataset=Dataset(id="slow", cases=[case("a")]),
            task=slow,
            scorers=[exact],
            checks=[rate("all pass").at_least(1)],
        )
        test_slow = eval_suite(definition, reporters=[RECORD])
        """,
    )

    # The `thread` method ends the whole process when the limit is over. A subprocess: it must not
    # end the process of this test.
    result = pytester.runpytest_subprocess("--timeout=0.2", "--timeout-method=thread", timeout=120)

    result.assert_outcomes(passed=2)
    assert result.ret == pytest.ExitCode.OK
    assert read_run(pytester).types[-1] == "RunCompleted"
