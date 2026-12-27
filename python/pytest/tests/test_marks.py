"""Which tests are the cases of an eval, and which mark applies to a case: the closest one wins.

`describe_eval` marks a module or a class, and `eval_case` marks a module, a class or a test.
pytest lists the marks of a test from the test up to its module, and the plugin takes the first
mark of its name. A farther mark must never replace a closer one: a wrong policy gives wrong
verdicts, and a wrong `xfail` or `skip` turns a known failure into a failure, or runs a case that
the dataset skips. Each test writes a small module with the header of `support.py` and reads the
record of its run.
"""

from __future__ import annotations

import xml.etree.ElementTree as ET

import pytest

from python.pytest.tests.support import read_run, read_runs, run_module, verbose, write_module


def test_a_class_with_its_own_describe_eval_inside_a_marked_module_is_its_own_eval(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        from evalmany.pytest import describe_eval

        pytestmark = describe_eval("module", task=task, reporters=[RECORD])

        def test_outer(run):
            assert run("ok") == "ok"

        @describe_eval(
            "klass", task=task, trials=3, verdict="majority", early_stop=False, reporters=[RECORD]
        )
        class TestKlass:
            def test_inner(self, run):
                assert run("ok") == "ok"
        """,
        "-v",
    )

    result.assert_outcomes(passed=2)
    result.stdout.re_match_lines(
        [
            verbose("test_outer", "PASSED (1/1 trials passed)"),
            verbose("TestKlass::test_inner", "PASSED (3/3 trials passed)"),
        ]
    )
    # The files of the runs are in the order of the eval names.
    klass, module = read_runs(pytester)
    assert klass.started["evalName"] == "klass"
    assert klass.started["dataset"]["size"] == 1
    assert klass.started["policy"] == {
        "trials": 3,
        "verdict": "majority",
        "earlyStop": False,
        "errorRetries": 0,
    }
    assert [e["caseId"] for e in klass.of_type("TrialStarted")] == ["test_inner"] * 3
    # The tests of the class are not cases of the module.
    assert module.started["evalName"] == "module"
    assert module.started["dataset"]["size"] == 1
    assert module.started["policy"]["trials"] == 1
    assert [e["caseId"] for e in module.of_type("CaseCompleted")] == ["test_outer"]


def test_the_tests_of_a_class_without_a_mark_are_cases_of_the_marked_module(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        from evalmany.pytest import describe_eval

        pytestmark = describe_eval("tickets", task=task, reporters=[RECORD])

        def test_plain(run):
            assert run("ok") == "ok"

        class TestTickets:
            def test_crash(self, run):
                assert run("ok") == "ok"
        """,
    )

    result.assert_outcomes(passed=2)
    run = read_run(pytester)
    assert run.started["dataset"]["size"] == 2
    # The id of a case is its node id, counted from the module or class that has the mark.
    assert [e["caseId"] for e in run.of_type("CaseCompleted")] == [
        "test_plain",
        "TestTickets::test_crash",
    ]


def test_a_class_that_sets_its_own_describe_eval_beats_the_one_that_it_inherits(
    pytester: pytest.Pytester,
) -> None:
    # One class for each model, built on a base class that has a mark too.
    result = run_module(
        pytester,
        """
        from evalmany.pytest import describe_eval

        @describe_eval("triage", task=task, labels={"model": "base"}, reporters=[RECORD])
        class TestBase:
            def test_double_charge(self, run):
                assert run("ok") == "ok"

        @describe_eval("triage", task=task, labels={"model": "mini"}, reporters=[RECORD])
        class TestMini(TestBase):
            pass
        """,
        "-v",
    )

    result.assert_outcomes(passed=2)
    runs = {run.started["labels"]["model"]: run for run in read_runs(pytester)}
    assert sorted(runs) == ["base", "mini"]
    # The tests that a class inherits are cases of the class, and the class has its own run.
    for run in runs.values():
        assert [e["caseId"] for e in run.of_type("CaseCompleted")] == ["test_double_charge"]


def test_a_class_that_sets_its_own_eval_case_beats_the_one_that_it_inherits(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        from evalmany.pytest import describe_eval, eval_case

        pytestmark = describe_eval("tickets", task=task, reporters=[RECORD])

        @eval_case(tags=["base"])
        class TestBase:
            def test_plain(self, run):
                assert run("ok") == "ok"

        @eval_case(tags=["derived"])
        class TestDerived(TestBase):
            pass
        """,
    )

    result.assert_outcomes(passed=2)
    started = read_run(pytester).of_type("CaseStarted")
    assert {e["caseId"]: e["tags"] for e in started} == {
        "TestBase::test_plain": ["base"],
        "TestDerived::test_plain": ["derived"],
    }


def test_the_closest_eval_case_mark_gives_its_tags_to_a_case(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        """
        from evalmany.pytest import describe_eval, eval_case

        pytestmark = [
            describe_eval("tickets", task=task, reporters=[RECORD]),
            eval_case(tags=["module"]),
        ]

        def test_module_level(run):
            assert run("ok") == "ok"

        @eval_case(tags=["class"])
        class TestTickets:
            def test_plain(self, run):
                assert run("ok") == "ok"

            @eval_case(tags=["method"])
            def test_marked(self, run):
                assert run("ok") == "ok"
        """,
    )

    result.assert_outcomes(passed=3)
    started = read_run(pytester).of_type("CaseStarted")
    assert {e["caseId"]: e["tags"] for e in started} == {
        "test_module_level": ["module"],
        "TestTickets::test_plain": ["class"],
        "TestTickets::test_marked": ["method"],
    }


def test_the_closest_eval_case_mark_replaces_the_marks_that_are_farther_away(
    pytester: pytest.Pytester,
) -> None:
    # The `xfail` of the method is not merged with the `skip` of its class: the method runs.
    result = run_module(
        pytester,
        """
        from evalmany.pytest import describe_eval, eval_case

        pytestmark = describe_eval("tickets", task=task, reporters=[RECORD])

        @eval_case(skip="not ready", tags=["class"])
        class TestLater:
            def test_inherited(self, run):
                raise AssertionError("it must not run")

            @eval_case(xfail="bug 7")
            def test_own(self, run):
                assert run("ok") == "wrong"
        """,
        "-rs",
    )

    result.assert_outcomes(skipped=2)
    run = read_run(pytester)
    outcomes = {e["caseId"]: (e["outcome"], e["reason"]) for e in run.of_type("CaseCompleted")}
    assert outcomes == {
        "TestLater::test_inherited": ("skip", "not ready"),
        "TestLater::test_own": ("xfail", "bug 7"),
    }
    # The method has the tags of its own mark, and that mark has none.
    (started,) = run.of_type("CaseStarted")
    assert (started["caseId"], started["tags"]) == ("TestLater::test_own", [])


def test_an_eval_case_mark_on_the_module_applies_to_each_test_that_has_no_closer_mark(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        from evalmany.pytest import describe_eval, eval_case

        pytestmark = [
            describe_eval("tickets", task=task, reporters=[RECORD]),
            eval_case(xfail="known"),
        ]

        def test_fails(run):
            assert run("ok") == "wrong"

        @eval_case(tags=["fixed"])
        def test_fails_for_real(run):
            assert run("ok") == "wrong"
        """,
    )

    result.assert_outcomes(skipped=1, failed=1)
    outcomes = {e["caseId"]: e["outcome"] for e in read_run(pytester).of_type("CaseCompleted")}
    assert outcomes == {"test_fails": "xfail", "test_fails_for_real": "fail"}


def test_a_unittest_testcase_in_a_marked_module_is_not_a_case_and_still_runs(
    pytester: pytest.Pytester,
) -> None:
    # A `unittest.TestCase` cannot take the fixture `run`, so the plugin leaves its tests alone.
    result = run_module(
        pytester,
        """
        import unittest

        from evalmany.pytest import describe_eval

        pytestmark = describe_eval("tickets", task=task, reporters=[RECORD])

        def test_a(run):
            assert run("ok") == "ok"

        class TestOld(unittest.TestCase):
            def test_b(self):
                self.assertEqual(1 + 1, 2)
        """,
        "-v",
    )

    result.assert_outcomes(passed=2)
    result.stdout.re_match_lines(
        [verbose("test_a", "PASSED (1/1 trials passed)"), verbose("TestOld::test_b", "PASSED")]
    )
    run = read_run(pytester)
    assert run.started["dataset"]["size"] == 1
    assert [e["caseId"] for e in run.of_type("CaseCompleted")] == ["test_a"]


# A plugin of the user (a conftest) that replaces the item of each plain test function with an item
# of a subclass, as pytest-asyncio does for a coroutine function.
REPLACE_ITEMS = """
    import pytest

    class Replacement(pytest.Function):
        pass

    @pytest.hookimpl(wrapper=True)
    def pytest_pycollect_makeitem(collector, name, obj):
        result = yield
        if isinstance(result, list) and [type(item) for item in result] == [pytest.Function]:
            return [Replacement.from_parent(collector, name=name, callobj=obj)]
        return result
"""


def test_a_plugin_that_replaces_the_item_of_a_test_after_the_plugin_still_gets_its_case(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        from evalmany.pytest import describe_eval

        pytestmark = describe_eval("tickets", task=task, reporters=[RECORD])

        def test_a(run):
            assert run("ok") == "ok"
        """,
        conftest=REPLACE_ITEMS,
    )

    result.assert_outcomes(passed=1)
    assert [e["caseId"] for e in read_run(pytester).of_type("CaseCompleted")] == ["test_a"]


def test_a_hook_that_drops_a_test_does_not_remove_its_case_from_the_eval(
    pytester: pytest.Pytester,
) -> None:
    # The user chose the tests that run, as `-k` does. The eval still has both cases. The hook is
    # in a plugin that registers when the session starts, which is after the plugin of evalmany.
    result = run_module(
        pytester,
        """
        from evalmany.pytest import describe_eval

        pytestmark = describe_eval(
            "tickets", task=task, checks=[rate("all pass").at_least(1)], reporters=[RECORD]
        )

        def test_a(run):
            assert run("ok") == "ok"

        def test_b(run):
            assert run("ok") == "ok"
        """,
        conftest="""
        class Drop:
            def pytest_collection_modifyitems(self, items):
                items[:] = [item for item in items if item.name != "test_b"]

        def pytest_sessionstart(session):
            session.config.pluginmanager.register(Drop(), "drop")
        """,
    )

    result.assert_outcomes(passed=1, skipped=1)
    run = read_run(pytester)
    assert run.started["dataset"]["size"] == 2
    (check,) = run.of_type("CheckCompleted")
    assert (check["outcome"], check["reason"]) == ("skip", "partial: 1 of 2 cases ran")


def test_a_case_that_a_skip_mark_of_pytest_skips_makes_the_set_check_partial_and_passes_the_session(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        import pytest

        from evalmany.pytest import describe_eval

        pytestmark = describe_eval(
            "tickets", task=task, checks=[rate("all pass").at_least(1)], reporters=[RECORD]
        )

        def test_a(run):
            assert run("ok") == "ok"

        @pytest.mark.skip(reason="not now")
        def test_b(run):
            raise AssertionError("it must not run")
        """,
        "-rs",
    )

    # The mark is a choice of the user, as `-k` is: the check skips, and the session passes.
    result.assert_outcomes(passed=1, skipped=2)
    assert result.ret == pytest.ExitCode.OK
    (check,) = read_run(pytester).of_type("CheckCompleted")
    assert (check["outcome"], check["reason"]) == ("skip", "partial: 1 of 2 cases ran")
    result.stdout.no_fnmatch_line("*= evalmany =*")


def test_the_dataset_hash_covers_the_ids_and_the_marks_of_every_case_and_nothing_else(
    pytester: pytest.Pytester,
) -> None:
    template = """
        import pytest

        from evalmany.pytest import describe_eval, eval_case

        pytestmark = describe_eval("tickets", task=task, reporters=[RECORD])

        {marks}
        def test_{name}(run):
            assert run("{text}") == "{text}"

        @pytest.mark.parametrize("n", {values}, ids=["x", "y"])
        def test_other(run, n):
            assert run("ok") == "ok"
        """

    def hash_of(*arguments: str, **changes: str) -> str:
        settings = {"marks": "", "name": "a", "text": "ok", "values": "[1, 2]"} | changes
        before = {run.started["runId"] for run in read_runs(pytester)}
        run_module(pytester, template.format(**settings), *arguments)
        (new,) = [run for run in read_runs(pytester) if run.started["runId"] not in before]
        digest: str = new.started["dataset"]["hash"]
        return digest

    baseline = hash_of()

    # The ids and the marks are in the hash. The body, the parameter values and the choice of the
    # tests that run are not: the hash tells the same cases from other cases.
    assert hash_of(text="other") == baseline
    assert hash_of(values="[3, 4]") == baseline
    assert hash_of("-k", "test_a") == baseline
    assert hash_of(name="renamed") != baseline
    assert hash_of(marks='@eval_case(tags=["new"])') != baseline
    assert hash_of(marks='@eval_case(skip="not now")') != baseline


def test_a_test_of_a_module_without_a_mark_keeps_its_skip_location_and_its_own_properties(
    pytester: pytest.Pytester,
) -> None:
    pytester.makepyfile(
        test_plain="""
        import pytest

        def test_plain(record_property):
            record_property("trials", "mine")
            pytest.skip("plain")
        """
    )
    write_module(
        pytester,
        """
        from evalmany.pytest import describe_eval

        pytestmark = describe_eval("tickets", task=task, reporters=[RECORD])

        def test_a(run):
            assert run("ok") == "ok"
        """,
    )

    result = pytester.runpytest("-rs", "--junitxml=report.xml", "-o", "junit_family=xunit1")

    # The plugin gives the location of its declaration to the skip of a case, and to no other test.
    lines = (pytester.path / "test_plain.py").read_text("utf-8").splitlines()
    skip_line = 1 + next(n for n, line in enumerate(lines) if "pytest.skip(" in line)
    result.assert_outcomes(passed=1, skipped=1)
    testcases = {
        testcase.get("name"): testcase
        for testcase in ET.parse(pytester.path / "report.xml").getroot().iter("testcase")
    }
    skipped = testcases["test_plain"].find("skipped")
    assert skipped is not None
    assert (skipped.text or "").endswith(f"test_plain.py:{skip_line}: plain")
    properties = {
        name: [(p.get("name"), p.get("value")) for p in testcase.iter("property")]
        for name, testcase in testcases.items()
    }
    assert properties == {
        "test_plain": [("trials", "mine")],
        "test_a": [("trials", "1/1 trials passed")],
    }


def test_an_item_that_is_no_test_function_runs_as_it_does_without_the_plugin(
    pytester: pytest.Pytester,
) -> None:
    # A doctest is an item, and not a `pytest.Function`: the plugin must skip it where it reads the
    # items of the session, for the order of the tests and for the set checks.
    result = run_module(
        pytester,
        """
        from evalmany.pytest import describe_eval

        pytestmark = describe_eval(
            "tickets", task=task, checks=[rate("all pass").at_least(1)], reporters=[RECORD]
        )

        def test_a(run):
            assert run("ok") == "ok"

        def helper():
            '''
            >>> 1 + 1
            2
            '''
        """,
        "--doctest-modules",
        "-v",
    )

    result.assert_outcomes(passed=3)
    result.stdout.re_match_lines(
        [
            r"test_demo\.py::test_demo\.helper PASSED.*",
            verbose("test_a", "PASSED (1/1 trials passed)"),
            verbose("set checks", "PASSED"),
        ]
    )
