"""A set check over some of its cases is not a pass.

When the user selected the tests (`-k`, a node id, `--deselect`), the check skips, and the session
passes. In every other case, the check is partial because a case did not run to a verdict: it
skipped while it ran (`ctx.skip`), or a filter dropped it. The test of the check still skips, but
the closing step fails the session, because a gate that checked part of the cases must not look
like a pass in CI. `test_plugins.py` has the case of pytest-xdist.
"""

from __future__ import annotations

import pytest

from python.pytest.tests.support import assert_case_outcomes, read_run, run_module

# `away` skips while it runs, as a case does when its API key is missing.
SKIPPING = """
    definition = define(
        case("one"),
        case("away", input="skip"),
        case("three"),
        checks=[rate("all pass").at_least(1)],
    )
    test_skipping = eval_suite(definition, reporters=[RECORD]{options})
"""

PASSING = """
    definition = define(
        case("one"), case("two"), case("three"), checks=[rate("all pass").at_least(1)]
    )
    test_selected = eval_suite(definition, reporters=[RECORD])
"""

# What a user can do to run some of the tests: each way leaves `three` out.
SELECTIONS = {
    "a name expression": ["-k", "one or two or checks"],
    "node ids": [
        "test_demo.py::test_selected[one]",
        "test_demo.py::test_selected[two]",
        "test_demo.py::test_selected[set checks]",
    ],
    "a deselected test": ["--deselect", "test_demo.py::test_selected[three]"],
}


def test_a_case_that_skips_while_it_runs_fails_the_session_and_none_of_the_tests(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(pytester, SKIPPING.format(options=""), "-rs")

    # `away` skips, so the check sees two of three cases, and `set checks` skips too.
    result.assert_outcomes(passed=2, skipped=2)
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    assert_case_outcomes(pytester, {"one": "pass", "away": "skip", "three": "pass"})
    run = read_run(pytester)
    assert run.case("away")["reason"] == "no account"
    (check,) = run.of_type("CheckCompleted")
    assert (check["outcome"], check["reason"]) == ("skip", "partial: 2 of 3 cases ran")


def test_a_filter_that_drops_a_case_fails_the_session_and_none_of_the_tests(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        definition = define(case("kept"), case("dropped"), checks=[rate("all pass").at_least(1)])
        test_filtered = eval_suite(
            definition, filter=lambda case: case.id == "kept", reporters=[RECORD]
        )
        """,
    )

    result.assert_outcomes(passed=1, skipped=2)
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    assert_case_outcomes(pytester, {"kept": "pass", "dropped": "skip"})
    run = read_run(pytester)
    assert run.case("dropped")["reason"] == "filtered out"
    (check,) = run.of_type("CheckCompleted")
    assert (check["outcome"], check["reason"]) == ("skip", "partial: 1 of 2 cases ran")


def test_a_case_that_skips_still_fails_the_session_when_the_user_selected_other_cases(
    pytester: pytest.Pytester,
) -> None:
    # `-k "not three"` drops `three` on purpose. `away` is still a case that skipped.
    result = run_module(pytester, SKIPPING.format(options=""), "-k", "not three")

    assert result.ret == pytest.ExitCode.TESTS_FAILED
    result.assert_outcomes(passed=1, skipped=2, deselected=1)
    assert_case_outcomes(pytester, {"one": "pass", "away": "skip"})
    (check,) = read_run(pytester).of_type("CheckCompleted")
    assert (check["outcome"], check["reason"]) == ("skip", "partial: 1 of 3 cases ran")


def test_partial_checks_fail_fails_the_test_of_the_set_checks_and_adds_no_line(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(pytester, SKIPPING.format(options=', partial_checks="fail"'))

    result.assert_outcomes(passed=2, skipped=1, failed=1)
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    assert_case_outcomes(pytester, {"one": "pass", "away": "skip", "three": "pass"})
    (check,) = read_run(pytester).of_type("CheckCompleted")
    assert (check["outcome"], check["reason"]) == ("fail", "partial: 2 of 3 cases ran")
    result.stdout.no_fnmatch_line("*= trialkit =*")


@pytest.mark.parametrize("arguments", SELECTIONS.values(), ids=SELECTIONS.keys())
def test_a_selection_of_the_user_leaves_the_set_check_partial_and_the_session_passes(
    pytester: pytest.Pytester, arguments: list[str]
) -> None:
    result = run_module(pytester, PASSING, "-rs", *arguments)

    # `three` did not run, and the user chose that: `set checks` skips, and nothing fails.
    result.assert_outcomes(passed=2, skipped=1)
    assert result.ret == pytest.ExitCode.OK
    assert_case_outcomes(pytester, {"one": "pass", "two": "pass"})
    (check,) = read_run(pytester).of_type("CheckCompleted")
    assert (check["outcome"], check["reason"]) == ("skip", "partial: 2 of 3 cases ran")
    result.stdout.no_fnmatch_line("*= trialkit =*")


def test_the_test_of_the_set_checks_alone_is_a_selection_too(pytester: pytest.Pytester) -> None:
    result = run_module(pytester, PASSING, "test_demo.py::test_selected[set checks]")

    result.assert_outcomes(skipped=1)
    assert result.ret == pytest.ExitCode.OK
    result.stdout.no_fnmatch_line("*= trialkit =*")


def test_a_session_in_which_every_case_skipped_fails(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        """
        test_nothing = eval_suite(
            define(case("a"), case("b")), filter=lambda case: False, reporters=[RECORD]
        )
        """,
        "-rs",
    )

    # pytest passes a session of skipped tests. A run that checked nothing is not a pass.
    result.assert_outcomes(skipped=2)
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    assert_case_outcomes(pytester, {"a": "skip", "b": "skip"})
