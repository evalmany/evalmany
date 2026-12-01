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


@pytest.mark.parametrize(
    ("selection", "called", "case_id", "check_test_failed"),
    [
        pytest.param(("-k", "test_keep"), "keep", "test_keep", 0, id="keyword"),
        pytest.param(("test_demo.py::TestOuter::test_keep",), "keep", "test_keep", 0, id="leaf"),
        pytest.param(
            ("test_demo.py::TestOuter::test_keep", "test_demo.py::TestOuter::set checks"),
            "keep",
            "test_keep",
            1,
            id="leaf-and-check",
        ),
        pytest.param(("test_demo.py::TestOuter::set checks",), "", None, 1, id="check-only"),
        pytest.param(
            ("test_demo.py::TestOuter::TestSibling::test_other[other]",),
            "fixture\nother\n",
            "TestSibling::test_other[other]",
            0,
            id="nested-leaf",
        ),
    ],
)
def test_marked_class_selection_keeps_the_full_check_inventory(
    pytester: pytest.Pytester,
    selection: tuple[str, ...],
    called: str,
    case_id: str | None,
    check_test_failed: int,
) -> None:
    full = run_module(
        pytester,
        """
        from pathlib import Path
        from trialkit.pytest import describe_eval

        def note(path, text):
            with Path(path).open("a") as stream:
                print(text, file=stream)

        def pytest_generate_tests(metafunc):
            if "row" in metafunc.fixturenames:
                note("generated.txt", "row")
                metafunc.parametrize("row", [case("other", tags=["sibling"])])

        @describe_eval(
            "outer", task=task, checks=[rate("all").at_least(1)],
            partial_checks="fail", reporters=[RECORD],
        )
        class TestOuter:
            def test_keep(self, run):
                note("calls.txt", "keep")
                assert run("ok") == "ok"

            class TestSibling:
                @pytest.fixture(autouse=True)
                def observed(self):
                    note("calls.txt", "fixture")

                def test_other(self, row, run):
                    note("calls.txt", row.id)
                    assert run(row.input) == row.expected
        """,
    )
    full.assert_outcomes(passed=3)
    dataset = read_run(pytester).started["dataset"]
    assert dataset["size"] == 2
    for path in (pytester.path / "results").glob("*.jsonl"):
        path.unlink()
    (pytester.path / "calls.txt").unlink()
    (pytester.path / "generated.txt").unlink()

    result = pytester.runpytest(*selection)

    assert result.ret != pytest.ExitCode.USAGE_ERROR, result.stderr.str()
    run = read_run(pytester)
    assert run.started["dataset"] == dataset
    (check,) = run.of_type("CheckCompleted")
    assert (check["outcome"], check["reason"]) == (
        "fail",
        f"partial: {int(case_id is not None)} of 2 cases ran",
    )
    assert [event["caseId"] for event in run.of_type("CaseStarted")] == (
        [] if case_id is None else [case_id]
    )
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    result.assert_outcomes(passed=int(case_id is not None), failed=check_test_failed)
    calls = pytester.path / "calls.txt"
    if called:
        assert calls.read_text().splitlines() == called.splitlines()
    else:
        assert not calls.exists()
    assert (pytester.path / "generated.txt").read_text().splitlines() == ["row"]


def test_exact_leaf_of_separately_marked_class_does_not_run_outer_cases(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        from trialkit.pytest import describe_eval

        @describe_eval("outer", task=task, reporters=[RECORD])
        class TestOuter:
            def test_unselected(self):
                raise AssertionError("unselected case ran")

            @describe_eval("inner", task=task, reporters=[RECORD])
            class TestInner:
                def test_leaf(self, run):
                    assert run("ok") == "ok"
        """,
        "test_demo.py::TestOuter::TestInner::test_leaf",
    )
    assert result.ret == pytest.ExitCode.OK, result.stderr.str()
    result.assert_outcomes(passed=1)
    run = read_run(pytester)
    assert run.started["evalName"] == "inner"
    assert run.started["dataset"]["size"] == 1
    assert [event["caseId"] for event in run.of_type("CaseCompleted")] == ["test_leaf"]


def test_python_collector_subclasses_keep_eval_cases_and_checks(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        """
        from unittest import TestCase
        from trialkit.pytest import describe_eval

        pytestmark = describe_eval(
            "custom collectors", task=task, reporters=[RECORD], checks=[rate("all").at_least(1)],
        )

        def test_direct(run):
            assert run("ok") == "ok"

        class TestCustom:
            def test_nested(self, run):
                assert run("ok") == "ok"

        class TestUnittest(TestCase):
            def test_ordinary(self):
                self.assertEqual(1 + 1, 2)
        """,
        "--doctest-modules",
        conftest="""
import pytest

class CustomModule(pytest.Module):
    pass

class CustomClass(pytest.Class):
    pass

def pytest_pycollect_makemodule(module_path, parent):
    return CustomModule.from_parent(parent, path=module_path)

@pytest.hookimpl(tryfirst=True)
def pytest_pycollect_makeitem(collector, name, obj):
    if name == "TestCustom":
        return CustomClass.from_parent(collector, name=name, obj=obj)
""",
    )
    result.assert_outcomes(passed=4)
    run = read_run(pytester)
    assert run.started["dataset"]["size"] == 2
    assert [event["caseId"] for event in run.of_type("CaseCompleted")] == [
        "test_direct",
        "TestCustom::test_nested",
    ]
    (check,) = run.of_type("CheckCompleted")
    assert check["outcome"] == "pass"


@pytest.mark.parametrize("owned_failure", [False, True], ids=["unmarked", "failed-owned"])
def test_collection_does_not_resolve_a_synthetic_class(
    pytester: pytest.Pytester, *, owned_failure: bool
) -> None:
    mark = '@describe_eval("owner", task=task, reporters=[RECORD])' if owned_failure else ""
    result = run_module(
        pytester,
        f"""
        from trialkit.pytest import describe_eval

        {mark}
        class TestOwner:
            def test_kept(self):
                pass

            class TestGroup:
                pass

        def test_ordinary():
            pass
        """,
        "--continue-on-collection-errors",
        conftest=f"""
import pytest

class GeneratedTest(pytest.Item):
    def runtest(self):
        pass

class SyntheticClass(pytest.Class):
    def collect(self):
        if {owned_failure!r}:
            raise self.CollectError("cannot collect generated group")
        yield GeneratedTest.from_parent(self, name="test_generated")

@pytest.hookimpl(tryfirst=True)
def pytest_pycollect_makeitem(collector, name, obj):
    if name == "TestGroup":
        return SyntheticClass.from_parent(collector, name="TestGroup[small]")
""",
    )
    if owned_failure:
        result.assert_outcomes(passed=1, errors=1, deselected=1)
        assert result.ret == pytest.ExitCode.TESTS_FAILED
        result.stdout.fnmatch_lines(["*cannot collect generated group*"])
    else:
        result.assert_outcomes(passed=3)
        assert result.ret == pytest.ExitCode.OK
    assert not (pytester.path / "results").exists()


@pytest.mark.usefixtures("keep_pytest_cache")
def test_last_failed_keeps_marked_module_inventory_without_importing_other_files(
    pytester: pytest.Pytester,
) -> None:
    pytester.makepyfile(
        test_unselected="""
        from pathlib import Path
        from trialkit.pytest import describe_eval

        Path("imported.txt").touch()
        pytestmark = describe_eval("unselected", task=lambda value: value, reporters=[])

        def test_other():
            pass
        """,
    )
    full = run_module(
        pytester,
        """
        from pathlib import Path
        from trialkit.pytest import describe_eval

        pytestmark = describe_eval(
            "selected", task=task, reporters=[RECORD],
            checks=[rate("half").at_least(0.5)], partial_checks="fail",
        )

        def test_good():
            Path("good.txt").touch()

        def test_bad():
            failed_once = Path("seed-failure")
            if not failed_once.exists():
                failed_once.touch()
                pytest.fail("seed the last-failed cache")
        """,
        ".",
    )
    full.assert_outcomes(passed=3, failed=1)
    dataset = read_run(pytester).started["dataset"]
    assert dataset["size"] == 2
    for path in (pytester.path / "results").glob("*.jsonl"):
        path.unlink()
    (pytester.path / "imported.txt").unlink()
    (pytester.path / "good.txt").unlink()

    result = pytester.runpytest("--lf", ".")

    result.assert_outcomes(passed=1)
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    assert not (pytester.path / "imported.txt").exists()
    assert not (pytester.path / "good.txt").exists()
    run = read_run(pytester)
    assert run.started["dataset"] == dataset
    assert run.case("test_bad")["outcome"] == "pass"
    (check,) = run.of_type("CheckCompleted")
    assert (check["outcome"], check["reason"]) == ("fail", "partial: 1 of 2 cases ran")


@pytest.mark.parametrize(
    ("selection", "partial_checks"),
    [
        pytest.param("TestOwner::test_kept", "fail", id="exact-node"),
        pytest.param("TestOwner", "skip", id="complete-owner"),
    ],
)
def test_directly_collected_function_refuses_an_incomplete_eval(
    pytester: pytest.Pytester, selection: str, partial_checks: str
) -> None:
    result = run_module(
        pytester,
        f"""
        from pathlib import Path
        from trialkit.pytest import describe_eval

        @describe_eval(
            "owner", task=task, reporters=[RECORD], checks=[rate("all").at_least(1)],
            partial_checks={partial_checks!r},
        )
        class TestOwner:
            def test_kept(self, run):
                Path("unexpected.txt").touch()
                assert run("ok") == "ok"

            class TestSibling:
                pass

        def test_unrelated():
            pass
        """,
        f"test_demo.py::{selection}",
        "test_demo.py::test_unrelated",
        "--continue-on-collection-errors",
        conftest="""
from pathlib import Path
import pytest

class DirectClass(pytest.Class):
    def collect(self):
        def test_generated():
            Path("unexpected.txt").touch()

        yield pytest.Function.from_parent(self, name="test_generated", callobj=test_generated)

@pytest.hookimpl(tryfirst=True)
def pytest_pycollect_makeitem(collector, name, obj):
    if name == "TestSibling":
        return DirectClass.from_parent(collector, name=name)
""",
    )
    result.assert_outcomes(passed=1, errors=1)
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    result.stdout.fnmatch_lines(
        ["*TestOwner::TestSibling::test_generated*pytest_pycollect_makeitem*"]
    )
    assert not (pytester.path / "unexpected.txt").exists()
    assert not (pytester.path / "results").exists()


@pytest.mark.parametrize(
    ("node", "replace_report"),
    [
        pytest.param("TestOuter::test_keep", False, id="native-failure"),
        pytest.param("TestOuter::test_keep", True, id="late-report"),
        pytest.param("TestOuter", True, id="visited-report"),
    ],
)
def test_eval_does_not_run_when_its_inventory_fails_collection(
    pytester: pytest.Pytester, node: str, *, replace_report: bool
) -> None:
    result = run_module(
        pytester,
        f"""
        from pathlib import Path
        from trialkit.pytest import describe_eval

        @describe_eval("outer", task=task, reporters=[RECORD])
        class TestOuter:
            def test_keep(self):
                Path("unexpected.txt").touch()

            class TestSibling:
                def pytest_generate_tests(self, metafunc):
                    if not {replace_report!r}:
                        raise ValueError("cannot collect eval sibling")

                def test_broken(self):
                    Path("unexpected.txt").touch()

        def test_unrelated():
            pass
        """,
        f"test_demo.py::{node}",
        "test_demo.py::test_unrelated",
        "--continue-on-collection-errors",
        conftest=(
            """
from copy import copy
import pytest

@pytest.hookimpl(wrapper=True, tryfirst=True)
def pytest_make_collect_report(collector):
    report = yield
    if collector.name == "TestSibling":
        report = copy(report)
        report.outcome = "failed"
        report.longrepr = "cannot collect eval sibling"
    return report
"""
            if replace_report
            else None
        ),
    )

    result.assert_outcomes(passed=1, errors=1)
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    result.stdout.fnmatch_lines(["*cannot collect eval sibling*"])
    assert not (pytester.path / "unexpected.txt").exists()
    assert not (pytester.path / "results").exists()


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
