"""What the test of a case does with each outcome of the case."""

from __future__ import annotations

import xml.etree.ElementTree as ET

import pytest

from python.pytest.tests.support import assert_case_outcomes, read_run, run_module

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
    result = run_module(pytester, OUTCOMES, "--junitxml=report.xml", "-o", "junit_family=xunit1")

    result.assert_outcomes(passed=2, failed=2, skipped=4, warnings=1)
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    assert_case_outcomes(
        pytester,
        {
            "passes": "pass",
            "fails": "fail",
            "errors": "error",
            "known-bug": "xfail",
            "fixed-bug": "xpass",
            "not-ready": "skip",
            "no-account": "skip",
        },
    )
    # Counts alone cannot detect two cases whose pytest results have been swapped.
    root = ET.parse(pytester.path / "report.xml").getroot()
    assert {
        item.get("name"): next(
            (child.tag for child in item if child.tag in {"failure", "skipped", "error"}),
            "passed",
        )
        for item in root.iter("testcase")
    } == {
        "test_outcomes[passes]": "passed",
        "test_outcomes[fails]": "failure",
        "test_outcomes[errors]": "failure",
        "test_outcomes[known-bug]": "skipped",
        "test_outcomes[fixed-bug]": "passed",
        "test_outcomes[not-ready]": "skipped",
        "test_outcomes[no-account]": "skipped",
        "test_outcomes[set checks]": "skipped",
    }


def test_every_case_is_in_the_record_of_the_run(pytester: pytest.Pytester) -> None:
    run_module(pytester, OUTCOMES)

    run = read_run(pytester)
    assert_case_outcomes(
        pytester,
        {
            "passes": "pass",
            "fails": "fail",
            "errors": "error",
            "known-bug": "xfail",
            "fixed-bug": "xpass",
            "not-ready": "skip",
            "no-account": "skip",
        },
    )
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
    # The README promises an AssertionError with trial counts and failing reasons.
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
    result.stdout.no_fnmatch_line("evalmany_test = *")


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
    assert "evalmany logs" in output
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
    assert "evalmany logs" in output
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
        test_broken = eval_suite(definition, reporters=[RECORD])
        """,
    )

    result.assert_outcomes(failed=1)
    assert_case_outcomes(pytester, {"errors": "error"})
    (trial,) = read_run(pytester).of_type("TrialCompleted")
    error = trial["error"]
    assert (error["name"], error["message"]) == ("RuntimeError", "model call failed")
    assert (error["cause"]["name"], error["cause"]["message"]) == ("ConnectionError", "refused")
    # The README promises that infrastructure errors fail with InfrastructureError.
    result.stdout.fnmatch_lines(
        [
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
        test_hangs = eval_suite(
            define(case("hangs", input="hang")), trial_timeout_ms=50, reporters=[RECORD]
        )
        """,
    )

    result.assert_outcomes(failed=1)
    assert_case_outcomes(pytester, {"hangs": "error"})
    # The README promises that infrastructure errors fail with InfrastructureError.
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
    assert_case_outcomes(pytester, {"no-account": "skip"})
    assert read_run(pytester).case("no-account")["reason"] == "no account"


def test_a_filter_skips_the_cases_that_it_drops(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        """
        definition = define(case("kept"), case("dropped"))
        test_filtered = eval_suite(
            definition, filter=lambda case: case.id == "kept", reporters=[RECORD]
        )
        """,
        "-rs",
    )

    result.assert_outcomes(passed=1, skipped=1)
    assert_case_outcomes(pytester, {"kept": "pass", "dropped": "skip"})
    assert read_run(pytester).case("dropped")["reason"] == "filtered out"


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
        "--junitxml=report.xml",
        "-o",
        "junit_family=xunit1",
    )

    # A throwing filter does not produce a case outcome, but the run still ends.
    result.assert_outcomes(failed=1)
    failure = ET.parse(pytester.path / "report.xml").find(".//testcase/failure")
    assert failure is not None
    message = failure.get("message", "")
    assert message.startswith("KeyError:")
    assert "no such tag" in message
    assert_case_outcomes(pytester, {})
    run = read_run(pytester)
    assert run.types[-1] == "RunCompleted"
    assert run.summary["stoppedBy"] == "error"


def test_a_pytest_skip_in_a_filter_stops_the_run_and_uses_redacted_text(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        def select(case):
            if case.id == "private":
                pytest.skip("private filter detail")
            return True

        def redact(record):
            if record["type"] == "Diagnostic":
                return {**record, "error": {"name": "Error", "message": "safe filter detail"}}
            return record

        test_filtered = eval_suite(
            define(case("kept"), case("private")), filter=select, redact=redact, reporters=[RECORD]
        )
        """,
    )

    result.assert_outcomes(passed=1, failed=1)
    assert "safe filter detail" in result.stdout.str()
    assert "private filter detail" not in result.stdout.str()
    assert_case_outcomes(pytester, {"kept": "pass"})
    assert read_run(pytester).summary["stoppedBy"] == "error"


def test_the_note_of_an_xpass_case_is_a_pytest_warning(pytester: pytest.Pytester) -> None:
    source = 'test_fixed = eval_suite(define(case("fixed-bug", xfail="bug 8")))'

    # The cache is not needed here and can fail to create on Windows, adding an unrelated warning.
    warned = run_module(pytester, source, "-p", "no:cacheprovider")
    warned.assert_outcomes(passed=1, warnings=1)
    # The README promises an xpass warning with the case's reason.
    warned.stdout.fnmatch_lines(
        ["*PytestWarning: marked xfail (bug 8) but passed; remove the mark"]
    )

    # It is a real warning, so the settings of the user apply: `-W error` fails the test, and the
    # failure shows the message and no frame of the plugin.
    failed = run_module(
        pytester, source, "-p", "no:cacheprovider", "-W", "error::pytest.PytestWarning"
    )
    failed.assert_outcomes(failed=1)
    # The README promises that warning-as-error fails an unexpected pass.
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
