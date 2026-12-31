"""Other pytest plugins that change how tests run, when they are installed.

None of them is a dependency of this package, so each test skips when its plugin is missing.
`test_order.py` and `test_session.py` check the same behavior without them.
"""

from __future__ import annotations

import xml.etree.ElementTree as ET

import pytest

from python.pytest.tests.support import (
    assert_case_outcomes,
    joined,
    read_run,
    read_runs,
    run_module,
    write_module,
)

FAILING_REPORTER = """
    class Failing:
        def on_event(self, event):
            if event["type"] == "RunStarted":
                raise OSError("disk full")
"""

FOUR_CASES = """
    definition = define(
        case("one"), case("two"), case("three"), case("four"),
        checks=[rate("all pass").at_least(1)],
    )
"""


def test_the_plugin_loads_when_pytest_xdist_is_blocked(pytester: pytest.Pytester) -> None:
    # `pytest_testnodedown` is a hook that pytest-xdist specifies. When that plugin is not there,
    # pytest must not refuse ours for a hook that nobody specified. This test needs no xdist.
    write_module(pytester, 'test_triage = eval_suite(define(case("a")), reporters=[RECORD])')

    result = pytester.runpytest("-p", "no:xdist")

    result.assert_outcomes(passed=1)
    assert read_run(pytester).types[-1] == "RunCompleted"


def test_xdist_gives_the_problems_of_each_worker_to_the_controller(
    pytester: pytest.Pytester,
) -> None:
    pytest.importorskip("xdist")
    write_module(
        pytester,
        joined(
            FAILING_REPORTER,
            FOUR_CASES,
            "test_four = eval_suite(definition, reporters=[Failing(), RECORD])",
        ),
    )

    result = pytester.runpytest_subprocess("-n", "2", timeout=120)

    # Each worker is a session, and a worker cannot fail the session of the controller by itself.
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    assert_case_outcomes(pytester, dict.fromkeys(("one", "two", "three", "four"), "pass"))
    # The README promises that the xdist controller reports worker closing errors.
    assert "demo: reporter error: OSError: disk full" in result.stdout.str()


@pytest.mark.parametrize("distribution", ["load", "loadfile", "loadscope"])
def test_interrupted_worker_counts_only_its_own_cases(
    pytester: pytest.Pytester, distribution: str
) -> None:
    pytest.importorskip("xdist")
    write_module(
        pytester,
        'test_pair = eval_suite(define(case("a"), case("b")), reporters=[RECORD])',
        conftest="""
            def pytest_runtest_teardown(item):
                if item.name == "test_pair[a]":
                    raise KeyboardInterrupt
        """,
    )

    # Only load splits this pair. With loadscope, b is the interrupted worker's next item.
    result = pytester.runpytest_subprocess("-n", "2", "--dist", distribution, timeout=120)
    assert result.ret == pytest.ExitCode.INTERRUPTED
    (interrupted,) = [
        run
        for run in read_runs(pytester)
        if any(case["caseId"] == "a" for case in run.of_type("CaseCompleted"))
    ]
    assert interrupted.case("a")["outcome"] == "pass"
    assert interrupted.summary["ok"] is (distribution == "load")
    assert interrupted.summary.get("stoppedBy") == (None if distribution == "load" else "signal")


def test_xdist_with_one_file_for_each_worker_runs_each_eval_once(pytester: pytest.Pytester) -> None:
    pytest.importorskip("xdist")
    write_module(
        pytester,
        joined(FOUR_CASES, "test_four = eval_suite(definition, reporters=[RECORD])"),
    )

    result = pytester.runpytest_subprocess("-n", "2", "--dist", "loadfile", timeout=120)

    # The whole file went to one worker, so there is one run, and `set checks` saw every case.
    result.assert_outcomes(passed=5)
    assert result.ret == pytest.ExitCode.OK
    result.stdout.no_fnmatch_line("*= evalmany =*")
    assert len(read_runs(pytester)) == 1


@pytest.mark.parametrize("distribution", ["loadfile", "loadscope"])
def test_xdist_treats_pytest_skips_as_a_user_selection(
    pytester: pytest.Pytester, distribution: str
) -> None:
    pytest.importorskip("xdist")
    write_module(
        pytester,
        """
        from evalmany.pytest import describe_eval

        pytestmark = describe_eval(
            "demo", task=task, checks=[rate("all pass").at_least(1)], reporters=[RECORD]
        )

        @pytest.mark.skip(reason="not now")
        def test_marked(run):
            raise AssertionError("not run")

        def test_first(run):
            assert run("ok") == "ok"

        @pytest.mark.skipif(True, reason="not available")
        def test_conditional(run):
            raise AssertionError("not run")

        @pytest.fixture
        def unavailable():
            pytest.skip("not available")

        def test_fixture(run, unavailable):
            raise AssertionError("not run")

        def test_last(run):
            assert run("ok") == "ok"
        """,
    )

    result = pytester.runpytest_subprocess("-n", "2", "--dist", distribution, timeout=120)

    result.assert_outcomes(passed=2, skipped=4)
    assert result.ret == pytest.ExitCode.OK
    result.stdout.no_fnmatch_line("*= evalmany =*")
    (check,) = read_run(pytester).of_type("CheckCompleted")
    assert check["outcome"] == "skip"


def test_xdist_treats_a_skip_on_another_worker_as_a_selection(pytester: pytest.Pytester) -> None:
    pytest.importorskip("xdist")
    write_module(
        pytester,
        """
        from evalmany.pytest import describe_eval

        pytestmark = describe_eval(
            "demo", task=task, checks=[rate("all pass").at_least(1)], reporters=[RECORD]
        )

        def test_first(run):
            assert run("ok") == "ok"

        @pytest.mark.skip(reason="not now")
        def test_second(run):
            raise AssertionError("not run")
        """,
    )

    # With three items, xdist's load scheduler assigns the first and last to one worker and the
    # skipped second case to the other. The check is partial only because the user skipped it.
    result = pytester.runpytest_subprocess("-n", "2", "--dist", "load", timeout=120)

    result.assert_outcomes(passed=1, skipped=2)
    assert result.ret == pytest.ExitCode.OK
    result.stdout.no_fnmatch_line("*= evalmany =*")


def test_xdist_still_fails_a_partial_check_when_another_worker_runs_and_skips_a_case(
    pytester: pytest.Pytester,
) -> None:
    pytest.importorskip("xdist")
    write_module(
        pytester,
        """
        from evalmany.pytest import describe_eval

        pytestmark = describe_eval(
            "demo", task=task, checks=[rate("all pass").at_least(1)], reporters=[RECORD]
        )

        def test_first(run):
            assert run("ok") == "ok"

        def test_second(run):
            run("skip")
        """,
    )

    result = pytester.runpytest_subprocess("-n", "2", "--dist", "load", timeout=120)

    assert result.ret == pytest.ExitCode.TESTS_FAILED
    result.stdout.fnmatch_lines(["*= evalmany =*", "*partial*"])


def test_xdist_treats_a_definition_case_skipped_by_a_fixture_as_a_selection(
    pytester: pytest.Pytester,
) -> None:
    pytest.importorskip("xdist")
    write_module(
        pytester,
        joined(
            FOUR_CASES,
            """
            @pytest.fixture(autouse=True)
            def skip_one(request):
                if request.node.callspec.params["evalmany_test"] == "two":
                    pytest.skip("not available")

            test_four = eval_suite(definition, reporters=[RECORD])
            """,
        ),
    )

    result = pytester.runpytest_subprocess("-n", "2", "--dist", "loadfile", timeout=120)

    result.assert_outcomes(passed=3, skipped=2)
    assert result.ret == pytest.ExitCode.OK
    result.stdout.no_fnmatch_line("*= evalmany =*")
    (check,) = read_run(pytester).of_type("CheckCompleted")
    assert check["outcome"] == "skip"


@pytest.mark.parametrize("clock", ["monotonic", "perf_counter"])
def test_a_clock_frozen_before_plugin_import_is_refused(
    pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch, clock: str
) -> None:
    pytester.makeconftest(
        f"""
        import time

        time.{clock} = lambda: 1.0
        pytest_plugins = ["pytest_evalmany"]
        """
    )
    pytester.makepyfile(
        """
        from evalmany.pytest import describe_eval

        pytestmark = describe_eval("frozen", task=lambda value: value, reporters=[])

        def test_case(eval_run):
            assert eval_run("ok") == "ok"
        """
    )
    monkeypatch.setenv("PYTEST_DISABLE_PLUGIN_AUTOLOAD", "1")

    result = pytester.runpytest_subprocess("-q", timeout=30)

    result.assert_outcomes(errors=1)
    result.stdout.fnmatch_lines(["*TypeError:*real monotonic clocks*"])


@pytest.mark.parametrize("with_checks", [False, True])
def test_xdist_never_runs_cases_assigned_to_another_worker(
    pytester: pytest.Pytester, *, with_checks: bool
) -> None:
    pytest.importorskip("xdist")
    checks = 'checks=[rate("all pass").at_least(1)]' if with_checks else ""
    write_module(
        pytester,
        f"""
        definition = define(*(case(str(i)) for i in range(8)), {checks})
        test_eval = eval_suite(definition, concurrency=4, reporters=[RECORD])
        """,
    )

    result = pytester.runpytest_subprocess("-n", "2", timeout=120)

    assert result.ret == (pytest.ExitCode.TESTS_FAILED if with_checks else pytest.ExitCode.OK)
    starts = [
        event["caseId"] for run in read_runs(pytester) for event in run.of_type("TrialStarted")
    ]
    assert sorted(starts) == [str(i) for i in range(8)]


def test_xdist_loadfile_keeps_definition_concurrency(pytester: pytest.Pytester) -> None:
    pytest.importorskip("xdist")
    write_module(
        pytester,
        """
        active = peak = 0

        async def overlapping(text, ctx):
            global active, peak
            active += 1
            peak = max(peak, active)
            ctx.metric("peak", peak)
            await asyncio.sleep(0)
            active -= 1
            return text

        definition = EvalDefinition(
            name="overlap", dataset=Dataset(cases=[case(str(i)) for i in range(8)]),
            task=overlapping, scorers=[exact],
        )
        test_eval = eval_suite(definition, concurrency=4, reporters=[RECORD])
        """,
    )

    result = pytester.runpytest_subprocess("-n", "2", "--dist", "loadfile", timeout=120)

    result.assert_outcomes(passed=8)
    (run,) = read_runs(pytester)
    trials = run.of_type("TrialCompleted")
    assert len(trials) == 8
    assert max(event["metrics"]["peak"] for event in trials) > 1


def test_xdist_with_one_file_for_each_worker_and_a_selection_passes(
    pytester: pytest.Pytester,
) -> None:
    pytest.importorskip("xdist")
    write_module(pytester, joined(FOUR_CASES, "test_four = eval_suite(definition)"))

    result = pytester.runpytest_subprocess(
        "-n", "2", "--dist", "loadfile", "-k", "one or two or checks", timeout=120
    )

    # Each worker dropped `three` and `four` on purpose. The check skips, and nothing fails.
    result.assert_outcomes(passed=2, skipped=1)
    assert result.ret == pytest.ExitCode.OK
    result.stdout.no_fnmatch_line("*= evalmany =*")


def test_xdist_without_loadfile_fails_the_session_and_names_the_option_that_fixes_it(
    pytester: pytest.Pytester,
) -> None:
    pytest.importorskip("xdist")
    write_module(
        pytester,
        joined(FOUR_CASES, "test_four = eval_suite(definition, reporters=[RECORD])"),
    )

    result = pytester.runpytest_subprocess("-n", "2", timeout=120)

    # Each worker got some of the five tests, so the `set checks` of a worker sees only its cases.
    # Every test passes or skips, and the session still fails: the gate did not check every case.
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    result.assert_outcomes(passed=4, skipped=1)
    assert_case_outcomes(pytester, dict.fromkeys(("one", "two", "three", "four"), "pass"))
    checks = [event for run in read_runs(pytester) for event in run.of_type("CheckCompleted")]
    assert any(check["outcome"] == "skip" for check in checks)
    # The README recommends --dist loadfile for split evals; this diagnostic gives that remedy.
    assert "Run pytest with `--dist loadfile`" in result.stdout.str()


@pytest.mark.parametrize("distribution", ["loadscope", "loadfile"])
def test_xdist_keeps_nested_cases_and_checks_together_with_loadfile(
    pytester: pytest.Pytester, distribution: str
) -> None:
    pytest.importorskip("xdist")
    write_module(
        pytester,
        """
        from evalmany.pytest import describe_eval

        @describe_eval("nested", task=task, checks=[rate("all pass").at_least(1)],
                       reporters=[RECORD])
        class TestTickets:
            def test_direct(self, eval_run):
                assert eval_run("direct") == "direct"

            class TestNested:
                def test_nested(self, eval_run):
                    assert eval_run("nested") == "nested"
        """,
    )

    result = pytester.runpytest_subprocess("-n", "2", "--dist", distribution, timeout=120)

    if distribution == "loadfile":
        assert result.ret == pytest.ExitCode.OK
        result.assert_outcomes(passed=3)
    else:
        assert result.ret == pytest.ExitCode.TESTS_FAILED
        result.assert_outcomes(passed=2, skipped=1)
        output = result.stdout.str()
        assert "Run pytest with `--dist loadfile`" in output
        assert "`--dist loadscope`" not in output


def test_xdist_without_loadfile_in_the_test_form_counts_the_cases_that_the_dataset_does_not_skip(
    pytester: pytest.Pytester,
) -> None:
    pytest.importorskip("xdist")
    write_module(
        pytester,
        """
        from evalmany.pytest import describe_eval, eval_case

        pytestmark = describe_eval(
            "demo", task=task, checks=[rate("all pass").at_least(1)], reporters=[RECORD]
        )

        def test_a(run):
            assert run("ok") == "ok"

        def test_b(run):
            assert run("ok") == "ok"

        @eval_case(skip="later")
        def test_c(run):
            raise AssertionError("it must not run")

        def test_d(run):
            assert run("ok") == "ok"
        """,
    )

    result = pytester.runpytest_subprocess("-n", "2", timeout=120)

    # A case that the dataset skips never counts, in whichever worker the skipped test lands.
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    result.assert_outcomes(passed=3, skipped=2)
    assert_case_outcomes(
        pytester, {"test_a": "pass", "test_b": "pass", "test_c": "skip", "test_d": "pass"}
    )
    checks = [
        event
        for run in read_runs(pytester)
        for event in run.of_type("CheckCompleted")
        if event["outcome"] == "skip"
    ]
    assert checks
    assert all(check["reason"].endswith("of 3 cases ran") for check in checks)


def test_xdist_a_worker_that_crashes_adds_no_line_to_the_evalmany_section(
    pytester: pytest.Pytester,
) -> None:
    pytest.importorskip("xdist")
    write_module(
        pytester,
        """
        import os

        def test_crash():
            os._exit(1)

        test_ok = eval_suite(define(case("a")), reporters=[RECORD])
        """,
    )

    result = pytester.runpytest_subprocess("-n", "1", "--max-worker-restart=1", timeout=120)

    # The crashed worker never gave its problems, and it had none to give: xdist reports the crash.
    # The eval ran in the worker that replaced it.
    result.assert_outcomes(passed=1, failed=1)
    assert_case_outcomes(pytester, {"a": "pass"})
    result.stdout.no_fnmatch_line("*= evalmany =*")


def test_a_plugin_that_runs_no_test_body_leaves_no_trial_counts_and_no_error(
    pytester: pytest.Pytester,
) -> None:
    # A plugin for a dry run may answer `pytest_pyfunc_call` before the plugin of evalmany. No body
    # runs and no run starts, so there is nothing to count, and the hook that counts must not fail.
    result = run_module(
        pytester,
        """
        from evalmany.pytest import describe_eval

        pytestmark = describe_eval(
            "demo", task=task, checks=[rate("all pass").at_least(1)], reporters=[RECORD]
        )

        def test_a(run):
            raise AssertionError("it must not run")
        """,
        "--junitxml=report.xml",
        "-o",
        "junit_family=xunit2",
        conftest="""
        import pytest

        @pytest.hookimpl(tryfirst=True)
        def pytest_pyfunc_call(pyfuncitem):
            return True
        """,
    )

    result.assert_outcomes(passed=2)
    root = ET.parse(pytester.path / "report.xml").getroot()
    assert [p.get("name") for p in root.findall(".//property")] == []
    assert read_runs(pytester) == []


def test_a_plugin_that_reruns_failed_tests_does_not_run_a_case_again(
    pytester: pytest.Pytester,
) -> None:
    pytest.importorskip("pytest_rerunfailures")
    write_module(
        pytester,
        """
        async def flaky(text, ctx):
            with open("calls.txt", "a") as file:
                file.write("call\\n")
            return "wrong"

        definition = EvalDefinition(
            name="flaky",
            dataset=Dataset(id="flaky", cases=[case("flaky-case")]),
            task=flaky,
            scorers=[exact],
        )
        test_flaky = eval_suite(definition, reporters=[RECORD])
        """,
    )

    result = pytester.runpytest_subprocess("--reruns", "2", timeout=120)

    result.assert_outcomes(failed=1)
    assert (pytester.path / "calls.txt").read_text("utf-8") == "call\n"
    assert len(read_run(pytester).of_type("TrialStarted")) == 1


def test_a_random_order_still_ends_with_set_checks(pytester: pytest.Pytester) -> None:
    pytest.importorskip("random_order")
    source = joined(FOUR_CASES, "test_four = eval_suite(definition)")
    dataset_order = ["one", "two", "three", "four"]
    shuffled = False
    # The order of a seed is the business of the plugin, so try several.
    for seed in range(1, 11):
        result = run_module(pytester, source, "-v", "--random-order", f"--random-order-seed={seed}")

        result.assert_outcomes(passed=5)
        order = [
            line.split("[", 1)[1].split("]", 1)[0]
            for line in result.outlines
            if line.startswith("test_demo.py::")
        ]
        assert order[-1] == "set checks"
        shuffled = shuffled or order[:-1] != dataset_order

    # Without the shuffle this test would prove nothing.
    assert shuffled
