"""What `eval_suite` does when you declare a suite: the tests that it makes, and what it checks.

`mypy` checks this file. The calls of `eval_suite` here write no generic argument: a type error
fails the type check, as it does for the tests of core.
"""

from __future__ import annotations

import asyncio
import inspect
import math
import re
import xml.etree.ElementTree as ET
from typing import Any

import pytest

from python.pytest.tests.support import (
    declare,
    echo,
    exact,
    read_runs,
    run_module,
    write_module,
)
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    Event,
    ScoreValue,
    TrialContext,
    dataset_hash,
    jsonl_file,
    rate,
    scorer,
)
from trialkit.core.adapter import Suite, create_suite, start_run
from trialkit.pytest import eval_suite


def define(
    *case_ids: Any, name: str = "demo", checks: bool = False
) -> EvalDefinition[str, str, str]:
    """An eval whose cases have these ids, and whose task answers its input."""
    return EvalDefinition(
        name=name,
        dataset=Dataset(
            id="demo", cases=[EvalCase(id=id, input="x", expected="x") for id in case_ids]
        ),
        task=echo,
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
        config={"model": "a", "effort": "low"},
        filter=lambda case: case.id != "b",
        partial_checks="fail",
        token_budget=1000,
    )

    assert callable(test)
    # Declaring does nothing else: the run starts when the first test runs.
    assert recorder.events == []


def test_session_and_worker_suites_use_the_rows_declared_for_collection() -> None:
    definition = define("original", checks=True)
    rows = definition.dataset.cases
    assert isinstance(rows, list)
    declaration = declare(definition, concurrency=2, reporters=[])
    rows[:] = [EvalCase("replacement", "x", expected="x")]

    async def exercise() -> None:
        assert declaration.make_worker_suite is not None
        for make in (declaration.make_suite, declaration.make_worker_suite):
            recorder = Recorder()
            suite = make(recorder)
            assert isinstance(suite, Suite)
            try:
                assert [test.name for test in suite.tests] == ["original", "set checks"]
                assert recorder.events == []
                assert (await suite.tests[0].run()).status == "pass"
                assert (await suite.tests[1].run()).status == "pass"
            finally:
                assert await suite.close() == []

    asyncio.run(exercise())


def test_session_and_worker_suites_keep_the_declared_scorers_and_checks() -> None:
    definition = define("a", checks=True)
    rows, scorers, checks = definition.dataset.cases, definition.scorers, definition.checks
    assert isinstance(rows, list)
    assert isinstance(scorers, list)
    assert isinstance(checks, list)
    rows[0] = EvalCase("a", "wrong", expected="right")
    declaration = declare(definition, reporters=[])
    scorers.clear()
    checks.clear()

    async def exercise() -> None:
        assert declaration.make_worker_suite is not None
        for make in (declaration.make_suite, declaration.make_worker_suite):
            recorder = Recorder()
            suite = make(recorder)
            assert isinstance(suite, Suite)
            with pytest.raises(AssertionError, match="exact"):
                await suite.tests[0].run()
            assert [test.name for test in suite.tests] == ["a", "set checks"]
            with pytest.raises(AssertionError, match="all pass"):
                await suite.tests[1].run()
            trials = [event for event in recorder.events if event["type"] == "TrialCompleted"]
            assert [(trial["outcome"], len(trial["scores"])) for trial in trials] == [("fail", 1)]
            assert await suite.close() == []

    asyncio.run(exercise())


def test_session_and_worker_dataset_hash_matches_the_answer_scored() -> None:
    answer = ["wrong"]
    dataset = Dataset(cases=[EvalCase("a", "x", expected=answer)])
    seen: list[list[str]] = []

    @scorer(name="array answer", version="1")
    def observe(case: EvalCase[str, list[str]], output: str, ctx: TrialContext) -> ScoreValue:
        assert case.expected is not None
        seen.append(list(case.expected))
        passed = [output] == case.expected
        return ScoreValue(float(passed), passed)

    declaration = declare(EvalDefinition("answers", dataset, echo, [observe]), reporters=[])
    answer[0] = "x"

    async def exercise() -> None:
        assert declaration.make_worker_suite is not None
        for i, make in enumerate((declaration.make_suite, declaration.make_worker_suite)):
            recorder = Recorder()
            suite = make(recorder)
            assert isinstance(suite, Suite)
            assert (await suite.tests[0].run()).status == "pass"
            # A case result does not wait for reporter delivery; suite close drains the queue.
            assert await suite.close() == []
            (started,) = [event for event in recorder.events if event["type"] == "RunStarted"]
            assert len(seen) == i + 1
            assert seen[i] == ["x"]
            assert started["dataset"]["hash"] == dataset_hash(dataset)

    asyncio.run(exercise())


def test_it_takes_the_options_of_create_suite_with_the_same_types_and_defaults() -> None:
    def options(function: Any) -> dict[str, tuple[Any, Any]]:
        return {
            name: (parameter.default, parameter.annotation)
            for name, parameter in inspect.signature(function).parameters.items()
            if parameter.kind is inspect.Parameter.KEYWORD_ONLY
        }

    mine, core = options(eval_suite), options(create_suite)
    # The adapter reuses the options of core. A new option of `create_suite` must reach the users.
    # One default differs: a suite of the adapter records when it gets no `reporters` (`None`), and
    # core records nothing.
    assert mine.pop("reporters") == (None, core.pop("reporters")[1])
    assert mine == core


@pytest.mark.parametrize("name", ["", 5, ["a"]])
def test_it_rejects_a_suite_name_that_is_not_a_non_empty_string(name: object) -> None:
    options: dict[str, Any] = {"name": name}

    with pytest.raises(TypeError) as raised:
        eval_suite(define("a"), **options)

    assert re.fullmatch(r"name must be a non-empty string, got .+", str(raised.value))


@pytest.mark.parametrize("options", [{}, {"name": "named"}])
def test_it_checks_the_name_of_the_eval_also_when_the_name_option_replaces_it(
    options: dict[str, Any],
) -> None:
    # `create_suite` checks the whole eval, as `start_run` does, and the eval needs a name.
    with pytest.raises(TypeError, match=re.escape('name must be a non-empty string, got ""')):
        eval_suite(define("a", name=""), **options)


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
        {"config": "model=a"},
        {"config": {"temperature": math.nan}},
        {"config": {"prompt": "cut \ud83d"}},
        {"reporters": "log"},
        {"reporters": ["log"]},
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


def test_the_id_of_a_test_is_the_id_of_its_case_also_when_a_plugin_renames_parameter_ids(
    pytester: pytest.Pytester,
) -> None:
    # `trialkit compare` pairs cases by id, so the id of a test must not depend on other plugins.
    result = run_module(
        pytester,
        'test_triage = eval_suite(define(case("a"), checks=[rate("all pass").at_least(1)]))',
        "--collect-only",
        "-q",
        conftest="""
        def pytest_make_parametrize_id(config, val, argname):
            return val.upper() if isinstance(val, str) else None
        """,
    )

    assert [line for line in result.outlines if line.startswith("test_demo.py::")] == [
        "test_demo.py::test_triage[a]",
        "test_demo.py::test_triage[set checks]",
    ]


def test_a_generated_test_describes_the_case_it_represents(pytester: pytest.Pytester) -> None:
    write_module(pytester, 'test_triage = eval_suite(define(case("a"), name="triage"))')

    items, _ = pytester.inline_genitems()

    (item,) = items
    assert isinstance(item, pytest.Function)
    assert item.name == "test_triage[a]"
    assert item.function.__doc__ == "A test of the eval suite triage: one case, or the set checks."


def test_the_package_exports_its_public_api_and_nothing_else() -> None:
    namespace: dict[str, Any] = {}

    exec("from trialkit.pytest import *", namespace)

    assert sorted(name for name in namespace if name != "__builtins__") == [
        "AsyncRunFixture",
        "AsyncScoreFixture",
        "RunFixture",
        "ScoreFixture",
        "describe_eval",
        "eval_case",
        "eval_suite",
        "with_defaults",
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
    # The README promises to validate the definition and options at declaration.
    result.stdout.fnmatch_lines([f"E*{message}"])


def test_a_declaration_records_names_and_a_factory_and_each_call_of_it_makes_a_new_suite() -> None:
    declaration = declare(define("a", "b", checks=True), name="triage [model a]")

    assert declaration.name == "triage [model a]"
    first, second = declaration.make_suite(Recorder()), declaration.make_suite(Recorder())
    assert first is not second
    assert isinstance(first, Suite)
    assert [test.name for test in first.tests] == ["a", "b", "set checks"]


def line_of(pytester: pytest.Pytester, text: str) -> int:
    """The line of `test_demo.py` that starts with `text`. It counts from 0, as pytest does in
    `item.location`. A message shows the next number, because a person counts from 1.
    """
    lines = (pytester.path / "test_demo.py").read_text("utf-8").splitlines()
    return next(number for number, line in enumerate(lines) if line.startswith(text))


def test_each_test_reports_the_module_and_the_line_of_the_declaration_as_its_location(
    pytester: pytest.Pytester,
) -> None:
    write_module(
        pytester,
        """
        test_triage = eval_suite(
            define(case("a"), case("b"), checks=[rate("all pass").at_least(1)])
        )
        """,
    )

    items, _ = pytester.inline_genitems()

    line = line_of(pytester, "test_triage = ")
    assert [item.location for item in items] == [
        ("test_demo.py", line, "test_triage[a]"),
        ("test_demo.py", line, "test_triage[b]"),
        ("test_demo.py", line, "test_triage[set checks]"),
    ]


def test_a_declaration_on_many_lines_reports_a_line_of_the_call(pytester: pytest.Pytester) -> None:
    write_module(
        pytester,
        """
        test_triage = eval_suite(
            define(case("a")),
            reporters=[RECORD],
        )
        """,
    )

    items, _ = pytester.inline_genitems()
    (item,) = items

    start = line_of(pytester, "test_triage = ")
    assert item.location[0] == "test_demo.py"
    # The line that Python gives for a call that spans lines depends on its version.
    assert item.location[1] is not None
    assert start <= item.location[1] <= start + 3


def test_a_skipped_test_reports_the_line_of_the_declaration_in_junit(
    pytester: pytest.Pytester,
) -> None:
    write_module(pytester, 'test_triage = eval_suite(define(case("away", input="skip")))')

    result = pytester.runpytest("-rs", "--junitxml=report.xml", "-o", "junit_family=xunit1")

    # A message counts the lines from 1, and `item.location` from 0.
    line = line_of(pytester, "test_triage = ") + 1
    result.assert_outcomes(skipped=1)
    root = ET.parse(pytester.path / "report.xml").getroot()
    testcase, skipped = root.find(".//testcase"), root.find(".//skipped")
    assert testcase is not None
    assert (testcase.get("file"), testcase.get("line")) == ("test_demo.py", str(line - 1))
    assert skipped is not None
    # The text of a skip keeps the whole path, as it does for a skip mark.
    assert (skipped.text or "").endswith(f"test_demo.py:{line}: no account")


def test_the_warning_of_an_xpass_case_reports_the_line_of_the_declaration(
    pytester: pytest.Pytester,
) -> None:
    write_module(pytester, 'test_fixed = eval_suite(define(case("fixed-bug", xfail="bug 8")))')

    result = pytester.runpytest()

    # The warning is not about the line after the declaration, where `stacklevel` would point.
    line = line_of(pytester, "test_fixed = ") + 1
    # The README promises an xpass warning at the declaration of the case.
    result.stdout.fnmatch_lines(
        [
            f"*test_demo.py:{line}: PytestWarning: marked xfail (bug 8) but passed; *",
            '*test_fixed = eval_suite(define(case("fixed-bug", xfail="bug 8")))',
        ]
    )
