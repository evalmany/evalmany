"""What the `set checks` test does with the results of the set checks."""

from __future__ import annotations

import pytest

from python.pytest.tests.support import assert_case_outcomes, read_run, run_module

CHECKED = """
    definition = define(
        case("good", tags=["good"]),
        case("bad", input="wrong", tags=["bad"]),
        case("away", input="skip"),
        checks=[
            rate("bad cases pass", where=tag("bad")).at_least(1),
            rate("good cases pass", where=tag("good")).at_least(1),
            rate("all cases pass").at_least(1),
        ],
    )
    test_checked = eval_suite(definition, reporters=[RECORD])
"""

TWO_CASES = """
    definition = define(
        case("first"),
        case("second"),
        checks=[
            rate("first passes", where=lambda case: case.id == "first").at_least(1),
            rate("all pass").at_least(1),
        ],
    )
    test_two = eval_suite(definition, reporters=[RECORD]{options})
"""


def test_it_fails_when_a_check_failed_and_records_every_check(pytester: pytest.Pytester) -> None:
    result = run_module(pytester, CHECKED)

    # `bad` fails its own test. `away` skips, so the check over all cases is partial.
    result.assert_outcomes(passed=1, failed=2, skipped=1)
    assert_case_outcomes(pytester, {"good": "pass", "bad": "fail", "away": "skip"})
    checks = read_run(pytester).of_type("CheckCompleted")
    assert [(check["name"], check["outcome"]) for check in checks] == [
        ("bad cases pass", "fail"),
        ("good cases pass", "pass"),
        ("all cases pass", "skip"),
    ]
    assert checks[-1]["reason"] == "partial: 2 of 3 cases ran"


def test_it_fails_when_a_check_raised(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        """
        def no_such_tag(case):
            raise KeyError("no such tag")

        definition = define(case("a"), checks=[rate("broken", where=no_such_tag).at_least(1)])
        test_broken = eval_suite(definition, reporters=[RECORD])
        """,
    )

    result.assert_outcomes(passed=1, failed=1)
    assert_case_outcomes(pytester, {"a": "pass"})
    (check,) = read_run(pytester).of_type("CheckCompleted")
    assert (check["name"], check["outcome"]) == ("broken", "error")
    assert "no such tag" in check["reason"]


def test_it_passes_when_every_check_passed(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        """
        definition = define(case("a"), case("b"), checks=[rate("all pass").at_least(1)])
        test_passing = eval_suite(definition)
        """,
    )

    result.assert_outcomes(passed=3)
    assert result.ret == pytest.ExitCode.OK


def test_it_skips_when_every_check_skipped_for_example_when_no_case_ran(
    pytester: pytest.Pytester,
) -> None:
    # The name filter keeps `set checks` and drops both cases.
    result = run_module(pytester, TWO_CASES.format(options=""), "-k", "checks", "-rs")

    result.assert_outcomes(skipped=1, deselected=2)
    assert_case_outcomes(pytester, {})
    checks = read_run(pytester).of_type("CheckCompleted")
    assert [(check["outcome"], check["reason"]) for check in checks] == [
        ("skip", "partial: 0 of 1 cases ran"),
        ("skip", "partial: 0 of 2 cases ran"),
    ]
    assert result.ret == pytest.ExitCode.OK


def test_it_passes_with_a_warning_that_lists_the_checks_that_skipped_when_only_some_skipped(
    pytester: pytest.Pytester,
) -> None:
    # `second` does not run, so the check over all cases is partial. The other check passes.
    result = run_module(pytester, TWO_CASES.format(options=""), "-k", "first or checks")

    result.assert_outcomes(passed=2, deselected=1, warnings=1)
    # The README promises a warning when some, but not all, set checks skip.
    result.stdout.fnmatch_lines(["*PytestWarning: - all pass: skip — partial: 1 of 2 cases ran"])
    result.stdout.no_fnmatch_line("*first passes: skip*")


def test_partial_checks_fail_makes_a_partial_check_fail_the_test(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        TWO_CASES.format(options=', partial_checks="fail"'),
        "-k",
        "checks",
    )

    result.assert_outcomes(failed=1, deselected=2)
    assert_case_outcomes(pytester, {})
    checks = read_run(pytester).of_type("CheckCompleted")
    assert [(check["outcome"], check["reason"]) for check in checks] == [
        ("fail", "partial: 0 of 1 cases ran"),
        ("fail", "partial: 0 of 2 cases ran"),
    ]


def test_the_set_checks_test_is_the_last_test_and_ends_the_run(pytester: pytest.Pytester) -> None:
    run_module(pytester, TWO_CASES.format(options=""))

    run = read_run(pytester)
    assert run.types[-2:] == ["CheckCompleted", "RunCompleted"]
    assert [event["outcome"] for event in run.of_type("CheckCompleted")] == ["pass", "pass"]
