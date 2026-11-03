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
