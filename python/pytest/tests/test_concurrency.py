"""Definition-suite look-ahead uses only the cases that pytest selected."""

from __future__ import annotations

import pytest

from python.pytest.tests.support import read_run, run_module


@pytest.mark.parametrize(
    ("selection", "order"),
    [
        ((), "forward"),
        (("-k", "[a] or [c]"), "forward"),
        ((), "reverse"),
    ],
)
def test_definition_cases_overlap_but_filtered_cases_never_start(
    pytester: pytest.Pytester, selection: tuple[str, ...], order: str
) -> None:
    result = run_module(
        pytester,
        """
        from pathlib import Path
        active = peak = 0
        calls = []

        async def overlapping(text, ctx):
            global active, peak
            calls.append(ctx.case_id)
            active += 1
            peak = max(peak, active)
            await asyncio.sleep(0)
            active -= 1
            Path("observed.txt").write_text(str(peak) + ":" + ",".join(calls))
            return "ok"

        definition = EvalDefinition(
            name="overlap", dataset=Dataset(cases=[case(i) for i in "abcd"]),
            task=overlapping, scorers=[exact],
        )
        test_eval = eval_suite(definition, concurrency=2, reporters=[RECORD])
    """,
        *selection,
        conftest="def pytest_collection_modifyitems(items): items.reverse()"
        if order == "reverse"
        else None,
    )
    expected = ["a", "c"] if selection else list("abcd")
    if order == "reverse":
        expected.reverse()
    result.assert_outcomes(passed=len(expected), deselected=4 - len(expected))
    peak, calls = (pytester.path / "observed.txt").read_text().split(":")
    assert peak == "2"
    assert calls.split(",") == expected
    run = read_run(pytester)
    assert [event["caseId"] for event in run.of_type("CaseStarted")] == expected


@pytest.mark.parametrize("skip_kind", ["skip", "skipif", "fixture"])
def test_pytest_skips_never_start_speculative_tasks(
    pytester: pytest.Pytester, skip_kind: str
) -> None:
    marker = (
        'skip(reason="do not call this service")'
        if skip_kind == "skip"
        else 'skipif(True, reason="do not call this service")'
    )
    result = run_module(
        pytester,
        """
        from pathlib import Path
        calls = []

        async def work(text, ctx):
            calls.append(ctx.case_id)
            Path("calls.txt").write_text(",".join(calls))
            return text

        definition = EvalDefinition(
            name="skip-ahead", dataset=Dataset(cases=[case("keep"), case("drop", input="bad")]),
            task=work, scorers=[exact],
        )
        test_eval = eval_suite(definition, concurrency=2, reporters=[RECORD])
        """,
        conftest=(
            """
import pytest

@pytest.fixture(autouse=True)
def admission(request):
    if request.node.callspec.params["trialkit_test"] == "drop":
        pytest.skip("do not call this service")
"""
            if skip_kind == "fixture"
            else f"""
import pytest

def pytest_collection_modifyitems(items):
    for item in items:
        if item.callspec.params["trialkit_test"] == "drop":
            item.add_marker(pytest.mark.{marker})
"""
        ),
    )
    result.assert_outcomes(passed=1, skipped=1)
    assert result.ret == 0
    assert (pytester.path / "calls.txt").read_text() == "keep"
    run = read_run(pytester)
    assert [event["caseId"] for event in run.of_type("CaseCompleted")] == ["keep"]
    assert run.summary["ok"]


def test_setup_hook_skips_never_start_speculative_tasks(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        """
        from pathlib import Path
        calls = []

        async def work(text, ctx):
            calls.append(ctx.case_id)
            Path("calls.txt").write_text(",".join(calls))
            return text

        definition = EvalDefinition(
            name="hook-admission",
            dataset=Dataset(cases=[case("keep"), case("drop", input="bad")]),
            task=work, scorers=[exact],
        )
        test_eval = eval_suite(definition, concurrency=2, reporters=[RECORD])
        """,
        conftest="""
import pytest

def pytest_runtest_setup(item):
    if item.callspec.params["trialkit_test"] == "drop":
        pytest.skip("do not call this service")
""",
    )
    result.assert_outcomes(passed=1, skipped=1)
    assert result.ret == pytest.ExitCode.OK
    assert (pytester.path / "calls.txt").read_text() == "keep"
    run = read_run(pytester)
    assert [event["caseId"] for event in run.of_type("CaseCompleted")] == ["keep"]
    assert run.summary["ok"]


@pytest.mark.parametrize(
    ("option", "value", "cause"),
    [("max_errors", 1, "maxErrors"), ("run_timeout_ms", 20, "runTimeout")],
)
def test_pytest_forwards_run_guards(
    pytester: pytest.Pytester, option: str, value: int, cause: str
) -> None:
    first = "throw" if option == "max_errors" else "hang"
    result = run_module(
        pytester,
        f'''
        test_eval = eval_suite(
            define(case("a", input="{first}"), case("b")),
            {option}={value}, reporters=[RECORD],
        )
    ''',
    )
    result.assert_outcomes(failed=1, skipped=1)
    run = read_run(pytester)
    assert run.summary["stoppedBy"] == cause
    assert run.case("b")["outcome"] == "skip"
    assert not run.summary["ok"]


def test_fixture_setup_precedes_each_definition_case(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        """
        from pathlib import Path
        observed = []

        @pytest.fixture(autouse=True)
        def admission(request):
            name = request.node.callspec.params["trialkit_test"]
            observed.append("setup " + name)

        async def work(text, ctx):
            observed.append("task " + ctx.case_id)
            Path("observed.txt").write_text(",".join(observed))
            return "ok"

        definition = EvalDefinition(
            name="admission", dataset=Dataset(cases=[case("a"), case("b")]),
            task=work, scorers=[exact],
        )
        test_eval = eval_suite(definition, concurrency=2, reporters=[RECORD])
        """,
    )
    result.assert_outcomes(passed=2)
    assert (pytester.path / "observed.txt").read_text() == "setup a,task a,setup b,task b"
