"""Other pytest plugins that change how tests run, when they are installed.

None of them is a dependency of this package, so each test skips when its plugin is missing.
`test_order.py` and `test_session.py` check the same behavior without them.
"""

from __future__ import annotations

import pytest

from python.pytest.tests.support import joined, read_run, read_runs, run_module, write_module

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
    result.stdout.fnmatch_lines(
        ["*= trialkit =*", "[[]gw?] demo: reporter error: OSError: disk full"]
    )


def test_xdist_with_one_file_for_each_worker_runs_each_eval_once(pytester: pytest.Pytester) -> None:
    pytest.importorskip("xdist")
    write_module(
        pytester,
        joined(FOUR_CASES, "test_four = eval_suite(definition, reporters=[RECORD])"),
    )

    result = pytester.runpytest_subprocess("-n", "2", "--dist", "loadfile", timeout=120)

    # The whole file went to one worker, so there is one run, and `set checks` saw every case.
    result.assert_outcomes(passed=5)
    assert len(read_runs(pytester)) == 1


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
            subject=flaky,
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
