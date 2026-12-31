"""The closing step: what the plugin does with the runs when the session ends."""

from __future__ import annotations

import json
import sys

import pytest

from evalmany.core.adapter import Run
from python.pytest.tests.support import joined, read_run, read_runs, run_module, write_module

THREE = """
    definition = define(
        case("bad", input="wrong"),
        case("good"),
        case("fine"),
        checks=[rate("all pass").at_least(1)],
    )
    test_three = eval_suite(definition, reporters=[RECORD])
"""

# A reporter that raises, as a results file that cannot be created does.
FAILING_REPORTER = """
    class Failing:
        def on_event(self, event):
            if event["type"] == "RunStarted":
                raise OSError("disk full")
"""

SPENDING = """
    definition = define(
        case("first", input="spend", expected="spend"),
        case("second", input="spend", expected="spend"),
    )
    test_spending = eval_suite(definition, token_budget={budget}, reporters=[RECORD])
"""


def test_a_name_filter_that_drops_set_checks_still_finishes_the_run(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(pytester, THREE, "-k", "good")

    result.assert_outcomes(passed=1, deselected=3)
    run = read_run(pytester)
    assert run.types[0] == "RunStarted"
    assert run.types[-1] == "RunCompleted"
    assert [event["caseId"] for event in run.of_type("CaseCompleted")] == ["good"]
    (check,) = run.of_type("CheckCompleted")
    assert (check["outcome"], check["reason"]) == ("skip", "partial: 1 of 3 cases ran")
    assert run.summary["ok"] is True


def test_a_name_filter_that_keeps_only_set_checks_runs_no_case(pytester: pytest.Pytester) -> None:
    result = run_module(pytester, THREE, "-k", "checks")

    result.assert_outcomes(skipped=1, deselected=3)
    run = read_run(pytester)
    assert run.types == ["RunStarted", "CheckCompleted", "RunCompleted"]


def test_a_name_filter_that_drops_every_test_starts_no_run(pytester: pytest.Pytester) -> None:
    result = run_module(pytester, THREE, "-k", "matches-nothing")

    assert result.ret == pytest.ExitCode.NO_TESTS_COLLECTED
    assert read_runs(pytester) == []


def test_x_stops_the_session_and_the_run_still_ends(pytester: pytest.Pytester) -> None:
    result = run_module(pytester, THREE, "-x")

    result.assert_outcomes(failed=1)
    result.stdout.no_fnmatch_line("*INTERNALERROR*")
    result.stderr.no_fnmatch_line("*INTERNALERROR*")
    run = read_run(pytester)
    assert [event["caseId"] for event in run.of_type("CaseCompleted")] == ["bad"]
    assert run.types[-1] == "RunCompleted"
    assert run.summary["ok"] is False


def test_recorded_node_id_reruns_only_the_failed_case(pytester: pytest.Pytester) -> None:
    result = run_module(pytester, THREE)
    result.assert_outcomes(failed=2, passed=2)
    target = read_run(pytester).case("bad")["test"]
    assert target == {
        "runner": "pytest",
        "file": "test_demo.py",
        "name": "test_demo.py::test_three[bad]",
    }
    pytester.runpytest(target["name"]).assert_outcomes(failed=1)


def test_a_reporter_error_fails_the_session_and_none_of_the_tests(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        joined(
            FAILING_REPORTER,
            """
            definition = define(case("a"), checks=[rate("all pass").at_least(1)])
            test_reporter = eval_suite(definition, reporters=[Failing(), RECORD])
            """,
        ),
    )

    result.assert_outcomes(passed=2)
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    # The README promises to report reporter errors during the closing step.
    assert "demo: reporter error: OSError: disk full" in result.stdout.str()
    # The error of a reporter never changes an outcome, and the other reporters get the whole run.
    assert read_run(pytester).types[-1] == "RunCompleted"


def test_reporter_cancelled_error_is_a_session_problem_not_a_crash(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        class Cancelled:
            async def on_event(self, event):
                if event["type"] == "TrialStarted":
                    raise asyncio.CancelledError("reporter cancelled")

        test_reporter = eval_suite(define(case("a")), reporters=[Cancelled(), RECORD])
        """,
    )

    result.assert_outcomes(passed=1)
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    assert "reporter error: CancelledError: reporter cancelled" in result.stdout.str()
    assert "INTERNALERROR" not in result.stderr.str()
    assert read_run(pytester).types[-1] == "RunCompleted"


def test_the_problems_of_a_session_show_in_red_on_a_terminal_with_colors(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        joined(
            FAILING_REPORTER,
            'test_reporter = eval_suite(define(case("a")), reporters=[Failing()])',
        ),
        "--color=yes",
    )

    # A problem that fails the session must not hide in the output: the title is red and bold, and
    # each line is red.
    title = next(line for line in result.outlines if "= evalmany =" in line)
    problem = next(line for line in result.outlines if "reporter error" in line)
    assert title.startswith("\x1b[31m\x1b[1m=")
    assert problem == "\x1b[31mdemo: reporter error: OSError: disk full\x1b[0m"


def test_the_problems_of_a_suite_name_it_with_the_name_option(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        joined(
            FAILING_REPORTER,
            """
            test_reporter = eval_suite(
                define(case("a")), name="triage [model a]", reporters=[Failing()]
            )
            """,
        ),
    )

    assert result.ret == pytest.ExitCode.TESTS_FAILED
    # The closing-step diagnostic identifies the suite by its configured name.
    assert "triage [model a]: reporter error: OSError: disk full" in result.stdout.str()


def test_a_run_that_the_token_budget_stopped_fails_the_session_and_none_of_the_tests(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(pytester, SPENDING.format(budget=10), "-rs")

    # The first case used the whole budget. The second does not start: its test skips.
    result.assert_outcomes(passed=1, skipped=1)
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    assert read_run(pytester).case("second")["outcome"] == "skip"
    assert read_run(pytester).summary["stoppedBy"] == "tokenBudget"


def test_a_budget_that_the_last_trial_used_up_does_not_fail_the_session(
    pytester: pytest.Pytester,
) -> None:
    # Both cases have their verdict. Nothing kept a case from starting.
    result = run_module(pytester, SPENDING.format(budget=20))

    result.assert_outcomes(passed=2)
    assert result.ret == pytest.ExitCode.OK
    result.stdout.no_fnmatch_line("*= evalmany =*")


def test_a_run_that_cannot_close_fails_the_session_and_not_the_process(
    pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def cannot_finish(self: object) -> None:
        raise RuntimeError("cannot finish")

    # With no set checks, only session close reaches the shared run finalizer.
    monkeypatch.setattr(Run, "_finish", cannot_finish)

    result = run_module(pytester, 'test_closing = eval_suite(define(case("a")))')

    result.assert_outcomes(passed=1)
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    # The README promises to report errors from closing the run.
    assert "demo: the run did not close: RuntimeError: cannot finish" in result.stdout.str()
    result.stdout.no_fnmatch_line("*INTERNALERROR*")


@pytest.mark.parametrize("checks", ["", ", checks=[rate('all pass').at_least(1)]"])
def test_a_reporter_is_closed_once_with_or_without_set_checks(
    pytester: pytest.Pytester, checks: str
) -> None:
    run_module(
        pytester,
        f"""
        class Closing:
            def on_event(self, event):
                pass

            def close(self):
                with open("closed.txt", "a") as file:
                    file.write("closed\\n")

        test_closing = eval_suite(define(case("a"){checks}), reporters=[Closing(), RECORD])
        """,
    )

    assert (pytester.path / "closed.txt").read_text("utf-8") == "closed\n"
    assert read_run(pytester).types[-1] == "RunCompleted"


def test_an_invalid_definition_fails_the_test_module_and_shows_no_frame_of_the_library(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        definition = EvalDefinition(
            name="invalid",
            dataset=Dataset(id="invalid", cases=[case("a")]),
            task=task,
            scorers=[],
            checks=[rate("all pass").at_least(1)],
        )
        test_invalid = eval_suite(definition, reporters=[RECORD])
        """,
    )

    # `eval_suite` checks the whole eval when pytest imports the module. No test exists, and no
    # run starts. The traceback ends in the line of the module, with no frame of the library.
    result.assert_outcomes(errors=1)
    # The README promises that the adapter validates definitions at declaration.
    result.stdout.fnmatch_lines(
        [
            'E*TypeError: eval "invalid" needs at least one scorer',
        ]
    )
    for library in ("*adapter.py*", "*validate.py*", "*run.py*", "*__init__.py*"):
        result.stdout.no_fnmatch_line(library)
    assert read_runs(pytester) == []


def test_a_test_fails_with_a_clear_message_when_the_plugin_is_blocked(
    pytester: pytest.Pytester,
) -> None:
    write_module(pytester, 'test_blocked = eval_suite(define(case("a")))')

    result = pytester.runpytest("-p", "no:evalmany")

    result.assert_outcomes(failed=1)
    # The README describes how to load the evalmany plugin.
    result.stdout.fnmatch_lines(["E*RuntimeError: the evalmany pytest plugin is not loaded*"])
    # The message is all of it: the test function and the plugin show no frame.
    for frame_of in ("*runs.py*", "*__init__.py*"):
        result.stdout.no_fnmatch_line(frame_of)


def test_with_plugin_autoload_off_the_plugin_loads_by_name_and_does_not_load_without_it(
    pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PYTEST_DISABLE_PLUGIN_AUTOLOAD", "1")
    write_module(pytester, 'test_loaded = eval_suite(define(case("a")), reporters=[RECORD])')

    without = pytester.runpytest()
    loaded = pytester.runpytest("-p", "pytest_evalmany")

    # The message names the variable and the option that fix it.
    without.assert_outcomes(failed=1)
    # The README names PYTEST_DISABLE_PLUGIN_AUTOLOAD and the explicit plugin option.
    without.stdout.fnmatch_lines(
        ["E*RuntimeError: the evalmany pytest plugin is not loaded*PYTEST_DISABLE_PLUGIN_AUTOLOAD*"]
    )
    loaded.assert_outcomes(passed=1)
    assert read_run(pytester).types[-1] == "RunCompleted"


def test_a_hook_of_the_user_at_the_end_of_the_session_finds_the_run_finished(
    pytester: pytest.Pytester,
) -> None:
    # The hook of a conftest reads the file of the run, for example to post it. It registers after
    # the plugin of evalmany, so it would run first unless the plugin runs first on purpose.
    result = run_module(
        pytester,
        'test_closing = eval_suite(define(case("a")), reporters=[RECORD])',
        conftest="""
        import glob
        import json

        def pytest_sessionfinish(session):
            (path,) = glob.glob("results/*.jsonl")
            with open(path, encoding="utf-8") as file:
                last = [json.loads(line)["type"] for line in file][-1]
            with open("last.txt", "w", encoding="utf-8") as out:
                out.write(last)
        """,
    )

    result.assert_outcomes(passed=1)
    assert (pytester.path / "last.txt").read_text("utf-8") == "RunCompleted"


def test_each_suite_of_a_module_has_its_own_run(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        """
        first = define(case("a"), name="first", checks=[rate("all pass").at_least(1)])
        second = define(case("b"), name="second")
        test_first = eval_suite(first, reporters=[RECORD], labels={"model": "m1"})
        test_second = eval_suite(second, reporters=[RECORD], labels={"model": "m2"})
        """,
    )

    result.assert_outcomes(passed=3)
    first, second = read_runs(pytester)
    assert (first.started["evalName"], first.started["labels"]) == ("first", {"model": "m1"})
    assert (second.started["evalName"], second.started["labels"]) == ("second", {"model": "m2"})
    assert first.started["runId"] != second.started["runId"]
    assert first.types[-1] == second.types[-1] == "RunCompleted"


def test_a_suite_that_has_no_selected_test_starts_no_run(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        """
        test_first = eval_suite(define(case("a"), name="first"), reporters=[RECORD])
        test_second = eval_suite(define(case("b"), name="second"), reporters=[RECORD])
        """,
        "-k",
        "test_second",
    )

    result.assert_outcomes(passed=1, deselected=1)
    (run,) = read_runs(pytester)
    assert run.started["evalName"] == "second"
    assert run.types[-1] == "RunCompleted"


def test_each_suite_has_its_own_event_loop_that_the_session_closes(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        LOOPS = {}

        def recording(name):
            async def record(text, ctx):
                LOOPS.setdefault(name, []).append(asyncio.get_running_loop())
                return text

            return EvalDefinition(
                name=name,
                dataset=Dataset(id=name, cases=[case("one"), case("two")]),
                task=record,
                scorers=[exact],
            )

        test_first = eval_suite(recording("first"))
        test_second = eval_suite(recording("second"))
        """,
        conftest="""
        import json
        import sys

        import pytest

        @pytest.hookimpl(trylast=True)
        def pytest_sessionfinish(session):
            loops = sys.modules["test_demo"].LOOPS
            first, second = loops["first"], loops["second"]
            first_ids, second_ids = {id(loop) for loop in first}, {id(loop) for loop in second}
            with open("loops.json", "w", encoding="utf-8") as file:
                json.dump(
                    {
                        "counts": [len(first), len(second)],
                        "unique": [len(first_ids), len(second_ids)],
                        "shared": first[0] is second[0],
                        "closed": all(loop.is_closed() for loop in first + second),
                    },
                    file,
                )
        """,
    )

    result.assert_outcomes(passed=4)
    assert json.loads((pytester.path / "loops.json").read_text("utf-8")) == {
        "counts": [2, 2],
        "unique": [1, 1],
        "shared": False,
        "closed": True,
    }


def test_session_close_does_not_wait_for_a_task_that_ignores_cancellation(
    pytester: pytest.Pytester,
) -> None:
    write_module(
        pytester,
        """
        async def stubborn(text, ctx):
            while True:
                try:
                    await asyncio.Event().wait()
                except asyncio.CancelledError:
                    pass

        definition = EvalDefinition(
            name="stubborn",
            dataset=Dataset(id="stubborn", cases=[case("only")]),
            task=stubborn,
            scorers=[exact],
        )
        test_stubborn = eval_suite(definition, reporters=[RECORD], trial_timeout_ms=200)
        """,
    )

    # The subprocess safety timeout turns a broken session close into a test failure. It is not a
    # duration assertion: the 200 ms trial timeout is the behavior this test checks.
    result = pytester.runpytest_subprocess(timeout=30)

    result.assert_outcomes(failed=1)
    run = read_run(pytester)
    assert run.types[-1] == "RunCompleted"
    assert run.case("only")["reason"] == "TimeoutError: trial timed out after 200 ms"


def test_ctrl_c_stops_the_session_and_the_run_still_ends(pytester: pytest.Pytester) -> None:
    write_module(
        pytester,
        """
        definition = define(
            case("first"),
            case("interrupted", input="interrupt"),
            case("third"),
            checks=[rate("all pass").at_least(1)],
        )
        # The limit keeps a failure of this test from hanging: a timeout ends the trial in error.
        test_interrupted = eval_suite(definition, reporters=[RECORD], trial_timeout_ms=10_000)
        """,
    )

    # A subprocess: the test raises SIGINT, and nothing may reach the process of this test.
    result = pytester.runpytest_subprocess(timeout=60)

    assert result.ret == pytest.ExitCode.INTERRUPTED
    # Ctrl+C and the stopped run are observable without CPython's traceback text.
    run = read_run(pytester)
    # The cancelled case has no result, and the later case did not start.
    assert [event["caseId"] for event in run.of_type("CaseCompleted")] == ["first"]
    assert run.types[-1] == "RunCompleted"
    # The record must not look like a clean run: a started case has no result.
    assert run.summary["stoppedBy"] == "signal"
    assert run.summary["ok"] is False


def test_ctrl_c_between_lookahead_tests_stops_the_run(pytester: pytest.Pytester) -> None:
    write_module(
        pytester,
        """
        started = asyncio.Event()

        async def task(text):
            if text == "hang":
                started.set()
                await asyncio.Event().wait()
            await started.wait()
            return text

        test_interrupt = eval_suite(
            define(case("first"), case("second", input="hang")),
            reporters=[RECORD], concurrency=2, trial_timeout_ms=10_000,
        )
        """,
        conftest="""
            def pytest_runtest_logreport(report):
                if report.when == "call" and report.passed:
                    raise KeyboardInterrupt
        """,
    )
    result = pytester.runpytest_subprocess(
        "-v",
        "-p",
        "no:xdist",
        "-p",
        "no:timeout",
        "-p",
        "no:asyncio",
        "-p",
        "no:anyio",
        "-p",
        "no:hypothesis",
        "-p",
        "no:rerunfailures",
        "-p",
        "no:random_order",
        "-p",
        "no:cov",
        timeout=60,
    )
    assert result.ret == pytest.ExitCode.INTERRUPTED
    run = read_run(pytester)
    assert run.summary["cases"]["pass"] == 1
    assert run.summary["ok"] is False
    assert run.summary["stoppedBy"] == "signal"


def test_a_second_session_in_one_process_runs_the_eval_again(pytester: pytest.Pytester) -> None:
    # `pytest.main()` twice in a script, a daemon or a notebook. The test module stays imported, so
    # `eval_suite` does not run again. The declaration must hold no run that the first session
    # finished: it would give the second session the results of the first, and call no task.
    write_module(
        pytester,
        """
        async def counting(text, ctx):
            with open("calls.txt", "a") as file:
                file.write(text + "\\n")
            return text

        definition = EvalDefinition(
            name="counting",
            dataset=Dataset(
                id="counting",
                cases=[case("a", input="a", expected="a"), case("b", input="b", expected="b")],
            ),
            task=counting,
            scorers=[exact],
            checks=[rate("all pass").at_least(1)],
        )
        test_counting = eval_suite(definition, reporters=[RECORD])
        """,
    )
    driver = pytester.makepyfile(
        driver="""
        import sys

        import pytest

        sessions = [pytest.main(["-q", "-p", "no:cacheprovider", "test_demo.py"]) for _ in "ab"]
        sys.exit(max(sessions))
        """
    )

    # A subprocess: the process that this test needs is one that runs two sessions.
    result = pytester.run(sys.executable, str(driver), timeout=120)

    assert result.ret == pytest.ExitCode.OK
    # Each session ran both cases, so the task got four calls.
    assert (pytester.path / "calls.txt").read_text("utf-8").splitlines() == ["a", "b", "a", "b"]
    first, second = read_runs(pytester)
    assert first.started["runId"] != second.started["runId"]
    for run in (first, second):
        assert len(run.of_type("TrialStarted")) == 2
        assert run.types[-1] == "RunCompleted"
