"""The option `sample` in both pytest forms: only the kept cases are tests (`spec/sampling.md`)."""

from __future__ import annotations

from typing import Any

import pytest

from evalmany.core import Dataset, EvalCase, EvalDefinition
from evalmany.pytest import describe_eval, eval_suite
from python.pytest.tests.support import echo, exact, read_run, run_module


def test_describe_eval_collects_the_kept_cases_and_deselects_the_others(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        from evalmany.pytest import describe_eval

        pytestmark = describe_eval(
            "demo",
            task=task,
            sample={"cases": 2, "seed": "pr"},
            checks=[rate("all pass").at_least(1)],
            reporters=[RECORD],
        )

        def test_a(run):
            assert run("ok") == "ok"

        def test_b(run):
            assert run("ok") == "ok"

        def test_c(run):
            assert run("ok") == "ok"

        def test_d(run):
            assert run("ok") == "ok"

        def test_e(run):
            assert run("ok") == "ok"

        def test_f(run):
            assert run("ok") == "ok"
        """,
    )

    # Two cases and the set checks run. The other four tests are not part of the run.
    result.assert_outcomes(passed=3, deselected=4)
    run = read_run(pytester)
    sample = run.started["sample"]
    assert sample["cases"] == 2
    assert sample["seed"] == "pr"
    assert sample["total"] == 6
    assert run.started["dataset"]["size"] == 6
    assert len(sample["ids"]) == 2
    assert [e["caseId"] for e in run.of_type("CaseCompleted")] == sample["ids"]
    (check,) = run.of_type("CheckCompleted")
    assert check["outcome"] == "pass"


def test_eval_suite_collects_a_test_for_each_kept_case(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        """
        test_demo = eval_suite(
            define(case("a"), case("b"), case("c"), case("d"), case("e"), case("f")),
            sample={"cases": 2, "seed": "pr"},
            reporters=[RECORD],
        )
        """,
    )

    result.assert_outcomes(passed=2)
    run = read_run(pytester)
    assert len(run.started["sample"]["ids"]) == 2
    assert [e["caseId"] for e in run.of_type("CaseCompleted")] == run.started["sample"]["ids"]


def test_a_sample_that_covers_the_module_runs_every_test_and_records_the_rule(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        from evalmany.pytest import describe_eval

        pytestmark = describe_eval(
            "demo", task=task, sample={"cases": 5, "seed": "pr"}, reporters=[RECORD]
        )

        def test_a(run):
            assert run("ok") == "ok"

        def test_b(run):
            assert run("ok") == "ok"
        """,
    )

    result.assert_outcomes(passed=2)
    assert read_run(pytester).started["sample"]["ids"] == ["test_a", "test_b"]


def test_a_bad_sample_fails_the_declaration_of_each_form() -> None:
    definition = EvalDefinition(
        name="demo",
        dataset=Dataset(cases=[EvalCase("a", "a", "a")]),
        task=echo,
        scorers=[exact],
    )
    bad: Any = {"cases": 0, "seed": "pr"}

    with pytest.raises(ValueError, match=r"sample\.cases must be an integer from 1 to .*got 0"):
        describe_eval("demo", task=echo, sample=bad, reporters=[])
    with pytest.raises(ValueError, match=r"sample\.cases must be an integer from 1 to .*got 0"):
        eval_suite(definition, sample=bad, reporters=[])
