"""What the test of a case does with each outcome of the case."""

from __future__ import annotations

import pytest

from python.pytest.tests.support import read_run, run_module, verbose

OUTCOMES = """
    definition = define(
        case("passes"),
        case("fails", input="wrong"),
        case("errors", input="throw"),
        case("known-bug", input="wrong", xfail="bug 7"),
        case("fixed-bug", xfail="bug 8"),
        case("not-ready", skip="not ready"),
        case("no-account", input="skip"),
        checks=[rate("all pass").at_least(1)],
    )
    test_outcomes = eval_suite(definition, reporters=[RECORD])
"""


def test_each_outcome_of_a_case_gives_one_outcome_of_its_test(pytester: pytest.Pytester) -> None:
    result = run_module(pytester, OUTCOMES, "-v")

    result.assert_outcomes(passed=2, failed=2, skipped=4, warnings=1)
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    result.stdout.re_match_lines(
        [
            verbose("test_outcomes[passes]", "PASSED"),
            verbose("test_outcomes[fails]", "FAILED"),
            verbose("test_outcomes[errors]", "FAILED"),
            verbose("test_outcomes[known-bug]", "SKIPPED (xfail: bug 7)"),
            verbose("test_outcomes[fixed-bug]", "PASSED"),
            verbose("test_outcomes[not-ready]", "SKIPPED (not ready)"),
            verbose("test_outcomes[no-account]", "SKIPPED (no account)"),
            # Five of the six cases that a check covers ran to an outcome: the check is partial.
            verbose("test_outcomes[set checks]", "SKIPPED"),
        ]
    )


def test_every_case_is_in_the_record_of_the_run(pytester: pytest.Pytester) -> None:
    run_module(pytester, OUTCOMES)

    run = read_run(pytester)
    outcomes = {event["caseId"]: event["outcome"] for event in run.of_type("CaseCompleted")}
    assert outcomes == {
        "passes": "pass",
        "fails": "fail",
        "errors": "error",
        "known-bug": "xfail",
        "fixed-bug": "xpass",
        "not-ready": "skip",
        "no-account": "skip",
    }
    assert run.types[0] == "RunStarted"
    assert run.types[-1] == "RunCompleted"


def test_a_failed_case_fails_its_test_with_the_reason_and_each_failing_score(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        definition = define(
            case("fails", input="wrong"),
            trials=2,
            early_stop=False,
        )
        test_fails = eval_suite(definition)
        """,
    )

    result.assert_outcomes(failed=1)
    result.stdout.fnmatch_lines(
        [
            "E*AssertionError: 0/2 trials passed, needs 2; exact: expected 'ok', got 'wrong'",
            "*trial 1: exact: expected 'ok', got 'wrong'",
            "*trial 2: exact: expected 'ok', got 'wrong'",
        ]
    )
    result.stdout.no_fnmatch_line("*InfrastructureError*")
    # pytest shows the message and no frame of the adapter or of `asyncio`.
    for frame_of in (
        "*adapter.py*",
        "*runs.py*",
        "*__init__.py*",
        "*runners.py*",
        "*base_events.py*",
    ):
        result.stdout.no_fnmatch_line(frame_of)
    # The generated test function has two arguments, and pytest would list them under its frame.
    result.stdout.no_fnmatch_line("trialkit_test = *")


def test_failed_cases_show_bounded_log_sections(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        """
        def logged(text, ctx):
            ctx.log("diagnostic <evidence>", data={"value": "x" * 1000})
            return text

        definition = EvalDefinition(
            name="logs",
            dataset=Dataset(cases=[case("pass"), case("fail", input="wrong")]),
            task=logged,
            scorers=[exact],
        )
        test_logs = eval_suite(definition, reporters=[RECORD])
        """,
    )
    result.assert_outcomes(passed=1, failed=1)
    output = result.stdout.str()
    assert "trialkit logs" in output
    assert "diagnostic <evidence>" in output
    assert "x" * 500 not in output


def test_failed_case_shows_logs_from_its_later_skipped_trial(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        """
        async def logged(text, ctx):
            ctx.log(f"trial {ctx.trial} evidence")
            if ctx.trial == 3:
                ctx.skip("stop")
            for _ in range(300):
                ctx.log("earlier filler")
            return "wrong"

        definition = EvalDefinition(
            name="skip logs",
            dataset=Dataset(cases=[case("fail")]),
            task=logged,
            scorers=[exact],
            trials=3,
            early_stop=False,
        )
        test_logs = eval_suite(definition, reporters=[RECORD])
        """,
    )
    result.assert_outcomes(failed=1)
    output = result.stdout.str()
    assert "trialkit logs" in output
    assert "trial 1 evidence" in output
    assert "trial 3 evidence" in output


def test_an_error_case_fails_its_test_with_one_line_and_the_task_traceback_as_its_cause(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        async def broken(text, ctx):
            try:
                raise ConnectionError("refused")
            except ConnectionError as error:
                raise RuntimeError("model call failed") from error

        definition = EvalDefinition(
            name="broken",
            dataset=Dataset(id="broken", cases=[case("errors")]),
            task=broken,
            scorers=[exact],
        )
        test_broken = eval_suite(definition)
        """,
    )

    result.assert_outcomes(failed=1)
    # The traceback of the task is the cause, and pytest prints it with the lines of the task. The
    # error of the test is one line, and no frame of the library is in either.
    result.stdout.fnmatch_lines(
        [
            '*raise ConnectionError("refused")*',
            "E*ConnectionError: refused*",
            "*The above exception was the direct cause of the following exception:*",
            '*raise RuntimeError("model call failed") from error*',
            "E*RuntimeError: model call failed*",
            "*The above exception was the direct cause of the following exception:*",
            "E*InfrastructureError: 0/0 trials passed, 1 error, needs 1; "
            "RuntimeError: model call failed",
        ]
    )
    for frame_of in ("*adapter.py*", "*runs.py*", "*__init__.py*", "*trial.py*", "*util.py*"):
        result.stdout.no_fnmatch_line(frame_of)
    result.stdout.no_fnmatch_line("*base_events.py*")


def test_a_trial_that_takes_too_long_fails_its_test_with_an_infrastructure_error(
    pytester: pytest.Pytester,
) -> None:
    # The timeout is what this test checks, so it is a real timer: 50 ms is the shortest wait
    # that the option allows us to be sure of on a slow machine.
    result = run_module(
        pytester,
        """
        test_hangs = eval_suite(define(case("hangs", input="hang")), trial_timeout_ms=50)
        """,
    )

    result.assert_outcomes(failed=1)
    result.stdout.fnmatch_lines(
        [
            "E*InfrastructureError: 0/0 trials passed, 1 error, needs 1; "
            "TimeoutError: trial timed out after 50 ms"
        ]
    )


def test_a_case_that_skips_while_it_runs_skips_its_test_with_the_reason(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        test_skips = eval_suite(define(case("no-account", input="skip")), reporters=[RECORD])
        """,
        "-rs",
    )

    result.assert_outcomes(skipped=1)
    result.stdout.fnmatch_lines(["SKIPPED*: no account"])
    assert read_run(pytester).case("no-account")["outcome"] == "skip"


def test_a_filter_skips_the_cases_that_it_drops(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        """
        definition = define(case("kept"), case("dropped"))
        test_filtered = eval_suite(definition, filter=lambda case: case.id == "kept")
        """,
        "-rs",
    )

    result.assert_outcomes(passed=1, skipped=1)
    result.stdout.fnmatch_lines(["SKIPPED*: filtered out"])


def test_a_filter_that_raises_fails_the_test_with_its_error_and_the_run_still_ends(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        def broken(case):
            raise KeyError("no such tag")

        test_broken = eval_suite(define(case("a")), filter=broken, reporters=[RECORD])
        """,
    )

    # The error is not a case outcome: it is the error of the test, and its traceback ends in the
    # filter of the module.
    result.assert_outcomes(failed=1)
    result.stdout.fnmatch_lines(["E*KeyError: 'no such tag'", "test_demo.py:*: KeyError"])
    assert read_run(pytester).types[-1] == "RunCompleted"


def test_the_note_of_an_xpass_case_is_a_pytest_warning(pytester: pytest.Pytester) -> None:
    source = 'test_fixed = eval_suite(define(case("fixed-bug", xfail="bug 8")))'

    # The cache is not needed here and can fail to create on Windows, adding an unrelated warning.
    warned = run_module(pytester, source, "-p", "no:cacheprovider")
    warned.assert_outcomes(passed=1, warnings=1)
    warned.stdout.fnmatch_lines(
        ["*PytestWarning: marked xfail (bug 8) but passed; remove the mark"]
    )

    # It is a real warning, so the settings of the user apply: `-W error` fails the test, and the
    # failure shows the message and no frame of the plugin.
    failed = run_module(
        pytester, source, "-p", "no:cacheprovider", "-W", "error::pytest.PytestWarning"
    )
    failed.assert_outcomes(failed=1)
    failed.stdout.fnmatch_lines(
        ["E*PytestWarning: marked xfail (bug 8) but passed; remove the mark"]
    )
    for frame_of in ("*runs.py*", "*__init__.py*"):
        failed.stdout.no_fnmatch_line(frame_of)


@pytest.mark.parametrize("case_id", ["with space", "ünïcode", "a/b", "brackets [1]"])
def test_a_case_id_that_pytest_changes_in_the_test_id_still_runs_its_own_case(
    pytester: pytest.Pytester, case_id: str
) -> None:
    result = run_module(
        pytester,
        f"""
        definition = define(case("other"), case({case_id!r}, input="wrong"))
        test_odd = eval_suite(definition, reporters=[RECORD])
        """,
    )

    result.assert_outcomes(passed=1, failed=1)
    assert read_run(pytester).case(case_id)["outcome"] == "fail"
