"""What `eval_suite` does when you declare a suite: the tests that it makes, and what it checks.

`mypy` checks this file. The calls of `eval_suite` here write no generic argument: a type error
fails the type check, as it does for the tests of core.
"""

from __future__ import annotations

import asyncio
import inspect
import math
import re
from typing import Any

import pytest

from python.pytest.tests.support import read_runs, run_module
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    Event,
    ScoreValue,
    TrialContext,
    jsonl_file,
    rate,
    scorer,
    start_run,
)
from trialkit.core.adapter import create_suite
from trialkit.pytest import eval_suite


@scorer(name="exact", version="1")
def exact(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    passed = output == case.expected
    return ScoreValue(1.0 if passed else 0.0, passed)


async def echo(text: str, ctx: TrialContext) -> str:
    return text


def define(
    *case_ids: Any, name: str = "demo", checks: bool = False
) -> EvalDefinition[str, str, str]:
    """An eval whose cases have these ids, and whose subject answers its input."""
    return EvalDefinition(
        name=name,
        dataset=Dataset(
            id="demo", cases=[EvalCase(id=id, input="x", expected="x") for id in case_ids]
        ),
        subject=echo,
        scorers=[exact],
        checks=[rate("all pass").at_least(1)] if checks else [],
    )


class Recorder:
    """A reporter that keeps the events that it gets."""

    def __init__(self) -> None:
        self.events: list[Event] = []

    def on_event(self, event: Event) -> None:
        self.events.append(event)


def error_of_start_run(definition: EvalDefinition[Any, Any, Any], **options: Any) -> Exception:
    """The error that `start_run` raises for the same definition and options."""
    with pytest.raises((TypeError, ValueError)) as raised:
        asyncio.run(start_run(definition, **options))
    return raised.value


def test_it_takes_every_option_and_infers_the_types_from_the_definition() -> None:
    recorder = Recorder()

    test = eval_suite(
        define("a", checks=True),
        name="triage [model a]",
        reporters=[recorder, jsonl_file(dir="results")],
        trial_timeout_ms=30_000,
        labels={"model": "a"},
        filter=lambda case: case.id != "b",
        partial_checks="fail",
        token_budget=1000,
    )

    assert callable(test)
    # Declaring does nothing else: the run starts when the first test runs.
    assert recorder.events == []


def test_it_takes_the_options_of_create_suite_with_the_same_types_and_defaults() -> None:
    def options(function: Any) -> dict[str, tuple[Any, Any]]:
        return {
            name: (parameter.default, parameter.annotation)
            for name, parameter in inspect.signature(function).parameters.items()
            if parameter.kind is inspect.Parameter.KEYWORD_ONLY
        }

    # The adapter reuses the options of core. A new option of `create_suite` must reach the users.
    assert options(eval_suite) == options(create_suite)


@pytest.mark.parametrize("name", ["", 5, ["a"]])
def test_it_rejects_a_suite_name_that_is_not_a_non_empty_string(name: object) -> None:
    options: dict[str, Any] = {"name": name}

    with pytest.raises(TypeError) as raised:
        eval_suite(define("a"), **options)

    assert re.fullmatch(r"name must be a non-empty string, got .+", str(raised.value))


def test_it_checks_the_name_of_the_eval_too_unless_the_name_option_replaces_it() -> None:
    with pytest.raises(TypeError, match=re.escape('name must be a non-empty string, got ""')):
        eval_suite(define("a", name=""))

    assert callable(eval_suite(define("a", name=""), name="named"))


@pytest.mark.parametrize(
    "options",
    [
        {"trial_timeout_ms": 0},
        {"trial_timeout_ms": 1.5},
        {"trial_timeout_ms": 2**31},
        {"trial_timeout_ms": math.inf},
        {"token_budget": 0},
        {"token_budget": math.nan},
        {"partial_checks": "maybe"},
        {"labels": {"model": 1}},
        {"labels": "model=a"},
    ],
    ids=str,
)
def test_it_raises_what_start_run_raises_for_an_option_but_when_the_suite_is_declared(
    options: dict[str, Any],
) -> None:
    expected = error_of_start_run(define("a"), **options)

    with pytest.raises(type(expected)) as raised:
        eval_suite(define("a"), **options)

    assert str(raised.value) == str(expected)


@pytest.mark.parametrize(
    "case_ids",
    [(), ("a", "a"), (5,), ("",), ("a", None)],
    ids=["no case", "two cases with one id", "a number", "an empty string", "None"],
)
def test_it_raises_what_start_run_raises_for_a_dataset_that_has_no_test_to_name(
    case_ids: tuple[Any, ...],
) -> None:
    definition = define(*case_ids)
    expected = error_of_start_run(definition)

    with pytest.raises(type(expected)) as raised:
        eval_suite(definition)

    assert type(raised.value) is TypeError
    assert str(raised.value) == str(expected)


def test_it_rejects_a_case_that_has_the_id_of_the_set_checks_test() -> None:
    with pytest.raises(TypeError, match=r'has a case with id "set checks"'):
        eval_suite(define("a", "set checks", checks=True))

    # Without set checks there is no such test, so the id is free.
    assert callable(eval_suite(define("a", "set checks")))


def test_it_makes_one_test_for_each_case_in_dataset_order_and_set_checks_last(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        definition = define(
            case("zeta"), case("alpha"), case("with space"), checks=[rate("all pass").at_least(1)]
        )
        test_triage = eval_suite(definition, reporters=[RECORD])
        """,
        "--collect-only",
        "-q",
    )

    assert [line for line in result.outlines if line.startswith("test_demo.py::")] == [
        "test_demo.py::test_triage[zeta]",
        "test_demo.py::test_triage[alpha]",
        "test_demo.py::test_triage[with space]",
        "test_demo.py::test_triage[set checks]",
    ]
    # Collecting is not running: no run started, so no reporter wrote anything.
    assert read_runs(pytester) == []


def test_it_makes_no_set_checks_test_for_an_eval_without_set_checks(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester, 'test_triage = eval_suite(define(case("a"), case("b")))', "--collect-only", "-q"
    )

    assert [line for line in result.outlines if line.startswith("test_demo.py::")] == [
        "test_demo.py::test_triage[a]",
        "test_demo.py::test_triage[b]",
    ]


def test_a_mark_on_the_function_or_on_the_module_applies_to_the_tests_of_a_suite(
    pytester: pytest.Pytester,
) -> None:
    pytester.makeini(
        "[pytest]\nmarkers =\n    on_module: a mark of the module\n    on_suite: a mark\n"
    )
    source = """
        import pytest

        pytestmark = pytest.mark.on_module
        marked = define(case("a1"), name="marked", checks=[rate("all pass").at_least(1)])
        test_marked = pytest.mark.on_suite(eval_suite(marked))
        test_other = eval_suite(define(case("b1"), name="other"))
        """

    on_suite = run_module(pytester, source, "-m", "on_suite")
    on_module = run_module(pytester, source, "-m", "on_module")

    # `a1` and `set checks` have both marks. `b1` has the mark of the module only.
    on_suite.assert_outcomes(passed=2, deselected=1)
    on_module.assert_outcomes(passed=3)


@pytest.mark.parametrize(
    ("call", "message"),
    [
        ("define()", 'TypeError: dataset "demo" has no cases'),
        (
            'define(case("a")), trial_timeout_ms=0',
            "ValueError: trial_timeout_ms must be an integer from 1 to 2147483647, got 0",
        ),
        ('define(case("a")), name=""', 'TypeError: name must be a non-empty string, got ""'),
        ('define(case("a"), case("a"))', 'TypeError: dataset "demo" has two cases with id "a"'),
    ],
    ids=["no case", "a wrong option", "a wrong name", "two cases with one id"],
)
def test_a_wrong_declaration_fails_the_test_module_when_pytest_collects_it(
    pytester: pytest.Pytester, call: str, message: str
) -> None:
    result = run_module(pytester, f"test_triage = eval_suite({call})", "-q")

    # The module fails at once, not its first test. A suite with no case has no test to fail.
    result.assert_outcomes(errors=1)
    result.stdout.fnmatch_lines([f"E*{message}"])
