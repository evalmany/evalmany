"""Tests of the checks before a run starts, and of `None` and whole floats for an option.

A wrong definition or option fails with a message that names the part. `run_eval`, `start_run` and
`create_suite` make the same checks, so each of them raises the same error, with no frame of core
that a runner would show.
"""

from __future__ import annotations

import asyncio
import dataclasses
import functools
import inspect
import math
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any, cast

import pytest

from evalmany.core import (
    AtLeast,
    Dataset,
    EvalCase,
    EvalDefinition,
    RunResult,
    ScoreValue,
    TrialContext,
    rate,
    run_eval,
    scorer,
    wilson,
)
from evalmany.core._policy import TrialPolicy
from evalmany.core._validate import RUN_OPTIONS
from evalmany.core.adapter import create_suite, eval_settings, start_run
from python.core.tests.support import (
    MemoryReporter,
    assert_frames_of_core_are_hidden,
    asynctest,
    scripted_eval,
    single_case_eval,
)

RIGHT = "right"


async def task(text: str, ctx: TrialContext) -> str:
    return RIGHT


def definition(**overrides: Any) -> Any:
    return single_case_eval(overrides.pop("task", task), **overrides)


def test_task_without_a_signature_receives_only_the_input(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[object, ...]] = []

    def lookup(key: str, *args: object) -> str:
        calls.append((key, *args))
        return {"in": RIGHT}[key]

    signature = inspect.signature

    def inspect_task(function: Any) -> inspect.Signature:
        if function is lookup:
            raise ValueError("no signature for builtin")
        return signature(function)

    monkeypatch.setattr(inspect, "signature", inspect_task)
    result = asyncio.run(run_eval(single_case_eval(lookup)))
    assert result.summary.cases["pass"] == 1
    assert calls == [("in",)]


@dataclass
class Ticket:
    text: str


WRONG_DEFINITIONS: list[tuple[dict[str, Any], type[Exception], str]] = [
    ({"task": 5}, TypeError, "task must be a function, got 5"),
    (
        {"task": lambda: RIGHT},
        TypeError,
        "task must take (input) or (input, ctx), but its signature is ()",
    ),
    (
        {"task": lambda a, b, c: RIGHT},
        TypeError,
        "task must take (input) or (input, ctx), but its signature is (a, b, c)",
    ),
    ({"scorers": "abc"}, TypeError, 'scorers must be a list or tuple of scorers, got "abc"'),
    ({"scorers": {}}, TypeError, "scorers must be a list or tuple of scorers, got {}"),
    (
        {"scorers": [object()]},
        TypeError,
        "scorers[0].name must be a non-empty string, got undefined",
    ),
    (
        {"scorers": [SimpleNamespace(name="a", version="1", score=5)]},
        TypeError,
        "scorers[0].score must be a function, got 5",
    ),
    (
        {"scorers": [lambda case, output, ctx: None]},
        TypeError,
        "scorers[0].score must be a function, got undefined; "
        "decorate a function with @scorer(name=..., version=...)",
    ),
    (
        {"scorers": [SimpleNamespace(score=lambda *_: None, version="1")]},
        TypeError,
        "scorers[0].name must be a non-empty string, got undefined",
    ),
    ({"checks": {}}, TypeError, "checks must be a list or tuple of set checks, got {}"),
    (
        {"checks": [object()]},
        TypeError,
        "checks[0].evaluate must be a function, got undefined",
    ),
    (
        {"checks": [rate("pass rate")]},
        TypeError,
        'checks[0].evaluate must be a function, got undefined; rate("pass rate") has no '
        "threshold: call .at_least(threshold)",
    ),
    (
        {"checks": [SimpleNamespace(name="c", evaluate=lambda results: None, where="billing")]},
        TypeError,
        'checks[0].where must be a function, got "billing"',
    ),
    (
        {"dataset": {"id": "d"}},
        TypeError,
        'dataset must be a Dataset, got {"id":"d"}',
    ),
    (
        {"dataset": Dataset(id="d", cases={})},  # type: ignore[arg-type]
        TypeError,
        "dataset.cases must be a list or tuple of EvalCase, got {}",
    ),
    (
        {"dataset": Dataset(id="d", cases=[{"id": "a", "input": "x"}])},  # type: ignore[list-item]
        TypeError,
        'dataset.cases[0] must be an EvalCase, got {"id":"a","input":"x"}',
    ),
    (
        {
            "dataset": Dataset(
                id="d", cases=[EvalCase(id="a", input="x"), EvalCase("b", Ticket("x"))]
            )
        },
        TypeError,
        "dataset.cases[1].input must be a JSON value: a Ticket is not a JSON value",
    ),
    (
        {"dataset": Dataset(id="d", cases=[EvalCase(id="a", input="cut \ud83d")])},
        TypeError,
        "dataset.cases[0].input must be a JSON value: a string has a lone surrogate",
    ),
    *[
        (
            {"dataset": Dataset(id="d", cases=[EvalCase(id="a", input="x", **{mark: value})])},  # type: ignore[arg-type]
            TypeError,
            f"dataset.cases[0].{mark} must be a non-empty string, got {shown}",
        )
        for mark in ("skip", "xfail")
        for value, shown in (
            (False, "false"),
            (True, "true"),
            (0, "0"),
            ("", '""'),
            ({}, "{}"),
            ([], "[]"),
            (5, "5"),
        )
    ],
]

WRONG_OPTIONS: list[tuple[dict[str, Any], type[Exception], str]] = [
    (
        {"reporters": 5},
        TypeError,
        "reporters must be a list or tuple of reporters, got 5"
        "; pass a list or tuple, such as [reporter]",
    ),
    (
        {"reporters": [5]},
        TypeError,
        "reporters[0].on_event must be a function, got undefined",
    ),
    ({"filter": "x"}, TypeError, 'filter must be a function, got "x"'),
]


class TestAWrongDefinitionOrOption:
    @pytest.mark.parametrize(
        ("overrides", "kind", "message"),
        WRONG_DEFINITIONS,
        ids=[row[2][:40] for row in WRONG_DEFINITIONS],
    )
    @asynctest
    async def test_raises_the_same_error_from_every_entry_point_and_hides_the_frames_of_core(
        self, overrides: dict[str, Any], kind: type[Exception], message: str
    ) -> None:
        reporter = MemoryReporter()
        wrong = definition(**overrides)

        with pytest.raises(kind) as from_run:
            await run_eval(wrong, reporters=[reporter])
        with pytest.raises(kind) as from_start:
            await start_run(wrong)
        with pytest.raises(kind) as from_suite:
            create_suite(wrong)

        assert str(from_run.value) == str(from_start.value) == str(from_suite.value) == message
        assert reporter.events == []
        for raised in (from_run, from_start, from_suite):
            assert_frames_of_core_are_hidden(raised.value)

    @pytest.mark.parametrize(
        ("options", "kind", "message"), WRONG_OPTIONS, ids=[row[2][:40] for row in WRONG_OPTIONS]
    )
    @asynctest
    async def test_raises_the_same_error_for_an_option(
        self, options: dict[str, Any], kind: type[Exception], message: str
    ) -> None:
        with pytest.raises(kind) as from_run:
            await run_eval(definition(), **options)
        with pytest.raises(kind) as from_suite:
            create_suite(definition(), **options)

        assert str(from_run.value) == str(from_suite.value) == message
        assert_frames_of_core_are_hidden(from_run.value)

    @asynctest
    async def test_refuses_a_definition_that_is_not_an_eval_definition(self) -> None:
        with pytest.raises(TypeError) as raised:
            await run_eval(cast("Any", "evals/capitals.py"))

        assert str(raised.value) == 'definition must be an EvalDefinition, got "evals/capitals.py"'

    @pytest.mark.parametrize("policy", [{"trials": 2}, None, "once", 3])
    def test_a_definition_has_no_policy_argument(self, policy: Any) -> None:
        assert "policy" not in inspect.signature(EvalDefinition).parameters

        with pytest.raises(TypeError, match="policy"):
            definition(policy=policy)

    @asynctest
    async def test_a_rate_without_a_threshold_fails_before_a_model_is_called(self) -> None:
        calls: list[str] = []

        async def counting(text: str, ctx: TrialContext) -> str:
            calls.append(text)
            return RIGHT

        wrong = single_case_eval(counting, checks=[rate("pass rate")])

        with pytest.raises(TypeError, match=r'rate\("pass rate"\) has no threshold'):
            await run_eval(wrong)
        assert calls == []

    @pytest.mark.parametrize("mark", ["skip", "xfail"])
    @asynctest
    async def test_refuses_a_mark_that_is_not_a_reason_before_any_trial_starts(
        self, mark: str
    ) -> None:
        # A row of data with `"xfail": false` must not turn a failing case into a known failure.
        calls: list[str] = []

        async def counting(text: str, ctx: TrialContext) -> str:
            calls.append(text)
            return "wrong"

        cases = [
            EvalCase(id="good", input="a", expected=RIGHT),
            EvalCase(id="bad", input="b", expected=RIGHT, **{mark: False}),  # type: ignore[arg-type]
        ]

        with pytest.raises(TypeError) as raised:
            await run_eval(single_case_eval(counting, dataset=Dataset(id="d", cases=cases)))

        assert str(raised.value) == f"dataset.cases[1].{mark} must be a non-empty string, got false"
        assert calls == []


class TestATaskThatTakesTheInputOnly:
    def one_argument(self, text: str) -> str:
        return RIGHT

    @pytest.mark.parametrize(
        "make",
        [
            lambda: lambda text: RIGHT,
            lambda: functools.partial(lambda prefix, text: RIGHT, "prefix"),
            lambda: TestATaskThatTakesTheInputOnly().one_argument,
            lambda: _CallableObject(),
        ],
        ids=["a lambda", "a partial", "a bound method", "an object that is callable"],
    )
    @asynctest
    async def test_calls_it_with_the_input_only(self, make: Any) -> None:
        result = await run_eval(definition(task=make()))

        assert result.cases[0].outcome == "pass"

    @asynctest
    async def test_calls_a_coroutine_function_with_the_input_only(self) -> None:
        async def one(text: str) -> str:
            return RIGHT

        assert (await run_eval(definition(task=one))).cases[0].outcome == "pass"

    @asynctest
    async def test_gives_the_context_to_a_function_that_can_take_it(self) -> None:
        seen: list[Any] = []

        def optional(text: str, ctx: TrialContext | None = None) -> str:
            seen.append(ctx)
            return RIGHT

        def variadic(*arguments: Any) -> str:
            seen.append(arguments[1])
            return RIGHT

        await run_eval(definition(task=optional))
        await run_eval(definition(task=variadic))

        assert all(isinstance(ctx, TrialContext) for ctx in seen)
        assert len(seen) == 2


class _CallableObject:
    def __call__(self, text: str) -> str:
        return RIGHT


def outcomes(result: RunResult) -> list[tuple[str, str, str | None]]:
    return [(c.case_id, c.outcome, c.reason) for c in result.cases]


def checked_eval() -> Any:
    definition_, _ = scripted_eval(
        {"good": ["pass"], "bad": ["fail"]}, checks=[rate("all").at_least(0.5)]
    )
    return definition_


# `run_eval` also takes `concurrency`; `test_run_options.py` checks every entry point's keywords.
RUN_EVAL_OPTIONS = (*RUN_OPTIONS, "concurrency")


def keyword_options(function: Any) -> set[str]:
    return {
        name
        for name, parameter in inspect.signature(function).parameters.items()
        if parameter.kind is inspect.Parameter.KEYWORD_ONLY
    }


class TestNoneIsTheDefault:
    """`undefined` is the default of an option in TypeScript, and `None` is its twin here."""

    @pytest.mark.parametrize("option", RUN_EVAL_OPTIONS)
    @asynctest
    async def test_run_eval_takes_it_as_an_option_that_is_not_given(self, option: str) -> None:
        plain = await run_eval(checked_eval())

        result = await run_eval(checked_eval(), **{option: None})

        assert outcomes(result) == outcomes(plain)
        assert [(c.outcome, c.reason) for c in result.checks] == [
            (c.outcome, c.reason) for c in plain.checks
        ]
        assert result.summary.ok == plain.summary.ok
        assert result.summary.stopped_by is None
        assert result.reporter_errors == ()

    @pytest.mark.parametrize("option", sorted(RUN_OPTIONS))
    @asynctest
    async def test_start_run_takes_it_as_an_option_that_is_not_given(self, option: str) -> None:
        definition_ = checked_eval()

        run = await start_run(definition_, **{option: None})
        for case in definition_.dataset.cases:
            await run.run_case(case)

        assert (await run.finish()).summary.cases["pass"] == 1

    @pytest.mark.parametrize("option", [*sorted(RUN_OPTIONS), "name"])
    @asynctest
    async def test_create_suite_takes_it_as_an_option_that_is_not_given(self, option: str) -> None:
        suite = create_suite(checked_eval(), **{option: None})

        assert suite.name == "scripted"
        assert [test.name for test in suite.tests] == ["good", "bad", "set checks"]
        assert (await suite.tests[0].run()).status == "pass"
        await suite.close()

    @asynctest
    async def test_every_option_at_once_gives_a_run_with_valid_events(self) -> None:
        # The fixture of `conftest.py` checks every event of every run against the schema.
        result = await run_eval(
            checked_eval(),
            reporters=None,
            concurrency=None,
            trial_timeout_ms=None,
            labels=None,
            config=None,
            filter=None,
            partial_checks=None,
            token_budget=None,
        )

        assert [c.outcome for c in result.cases] == ["pass", "fail"]

    def test_the_fields_of_a_case_are_defaults_when_they_are_none(self) -> None:
        case = EvalCase(id="a", input="x", expected=None, tags=None, metadata=None)  # type: ignore[arg-type]

        assert (case.tags, case.metadata, case.expected, case.skip, case.xfail) == (
            (),
            {},
            None,
            None,
            None,
        )

    @asynctest
    async def test_a_case_whose_marks_are_none_runs_as_a_case_without_marks(self) -> None:
        async def wrong(text: str, ctx: TrialContext) -> str:
            return "wrong"

        case = EvalCase(
            id="only",
            input="x",
            expected=RIGHT,
            skip=None,
            xfail=None,
            tags=None,  # type: ignore[arg-type]
            metadata=None,  # type: ignore[arg-type]
        )

        result = await run_eval(single_case_eval(wrong, dataset=Dataset(id="d", cases=[case])))

        # Not skipped and not a known failure: a failure that the gate sees.
        assert (result.cases[0].outcome, result.summary.ok) == ("fail", False)

    @asynctest
    async def test_a_definition_that_gives_none_for_its_policy_and_checks_runs(self) -> None:
        result = await run_eval(
            definition(trials=None, verdict=None, early_stop=None, error_retries=None, checks=None)
        )

        assert result.cases[0].outcome == "pass"
        assert result.checks == ()

    def test_the_list_of_policy_fields_is_complete(self) -> None:
        names = {"trials", "verdict", "early_stop", "error_retries"}

        assert {field.name for field in dataclasses.fields(TrialPolicy)} == names
        assert names <= {field.name for field in dataclasses.fields(EvalDefinition)}
        assert names <= keyword_options(eval_settings)

    @pytest.mark.parametrize("field", ["trials", "verdict", "early_stop", "error_retries"])
    @asynctest
    async def test_a_policy_field_that_is_none_is_the_default(self, field: str) -> None:
        events: list[Any] = []

        class Raw:
            def on_event(self, event: Any) -> None:
                events.append(event)

        eval_, _ = scripted_eval({"a": ["pass"]}, **{field: None})
        await run_eval(eval_, reporters=[Raw()])

        assert events[0]["policy"] == {
            "trials": 1,
            "verdict": "all",
            "earlyStop": True,
            "errorRetries": 0,
        }

    @asynctest
    async def test_add_usage_takes_none_as_zero(self) -> None:
        async def adds(text: str, ctx: TrialContext) -> str:
            ctx.add_usage(None, None)
            ctx.add_usage(input_tokens=None, output_tokens=5)
            return RIGHT

        result = await run_eval(single_case_eval(adds))

        usage = result.summary.usage
        assert (usage.input_tokens, usage.output_tokens) == (0, 5)


def _fields(value: Any) -> dict[str, Any]:
    return {field.name: getattr(value, field.name) for field in dataclasses.fields(value)}


class TestWholeFloatsForIntegerOptions:
    """`60.0 * 1000` is a whole number in JavaScript, and a `float` in Python."""

    @asynctest
    async def test_a_timeout_in_milliseconds_that_is_a_whole_float(self) -> None:
        async def slow(_: str) -> str:
            await asyncio.Event().wait()
            return RIGHT

        # The real timer proves that an integral float sets the deadline and formats as an int.
        result = await run_eval(definition(task=slow), trial_timeout_ms=20.0)  # type: ignore[arg-type]

        assert result.cases[0].outcome == "error"
        assert result.cases[0].reason == "TimeoutError: trial timed out after 20 ms"

    @asynctest
    async def test_a_token_budget_that_is_a_whole_float_and_the_text_of_the_reason(self) -> None:
        async def spends(text: str, ctx: TrialContext) -> str:
            ctx.add_usage(input_tokens=10)
            return RIGHT

        eval_, _ = scripted_eval({"a": ["pass"], "b": ["pass"]}, task=spends)

        result = await run_eval(eval_, token_budget=10.0)  # type: ignore[arg-type]

        assert [(c.outcome, c.reason) for c in result.cases][1] == (
            "skip",
            "token budget of 10 reached",
        )

    @asynctest
    async def test_a_concurrency_that_is_a_whole_float(self) -> None:
        running = peak = 0
        gate = asyncio.Event()

        async def waits(text: str, ctx: TrialContext) -> str:
            nonlocal running, peak
            running += 1
            peak = max(peak, running)
            if running == 2:
                gate.set()
            await gate.wait()
            running -= 1
            return RIGHT

        eval_, _ = scripted_eval({name: ["pass"] for name in "abcd"}, task=waits)

        await run_eval(eval_, concurrency=2.0)

        assert peak == 2

    @asynctest
    async def test_a_policy_with_whole_floats_gives_ints_in_the_event(self) -> None:
        events: list[Any] = []

        class Raw:
            def on_event(self, event: Any) -> None:
                events.append(event)

        eval_, _ = scripted_eval(
            {"a": ["pass", "pass"]},
            trials=3.0,
            verdict=AtLeast(2.0),  # type: ignore[arg-type]
            error_retries=1.0,
        )

        await run_eval(eval_, reporters=[Raw()])

        shown = events[0]["policy"]
        assert shown == {
            "trials": 3,
            "verdict": {"atLeast": 2},
            "earlyStop": True,
            "errorRetries": 1,
        }
        assert type(shown["trials"]) is int
        assert type(shown["verdict"]["atLeast"]) is int
        assert type(shown["errorRetries"]) is int

    @pytest.mark.parametrize("value", [1.5, math.nan, True])
    @asynctest
    async def test_still_refuses_a_number_that_is_not_whole(self, value: Any) -> None:
        for option in ("trial_timeout_ms", "token_budget", "concurrency"):
            with pytest.raises(ValueError, match=option):
                await run_eval(definition(), **{option: value})

    @pytest.mark.parametrize("option", ["trial_timeout_ms", "token_budget"])
    @asynctest
    async def test_refuses_an_infinite_number_but_for_a_concurrency(self, option: str) -> None:
        with pytest.raises(ValueError, match=option):
            await run_eval(definition(), **cast("dict[str, Any]", {option: math.inf}))
        assert (await run_eval(definition(), concurrency=math.inf)).summary.ok

    def test_wilson_takes_whole_floats_as_counts(self) -> None:
        assert wilson(3.0, 10.0) == wilson(3, 10)  # type: ignore[arg-type]
        with pytest.raises(ValueError, match="wilson"):
            wilson(1.5, 2)  # type: ignore[arg-type]


def test_infers_the_types_from_a_task_that_takes_the_input_only() -> None:
    # mypy checks this: no generic argument, and the task has one parameter.
    def length(text: str) -> int:
        return len(text)

    @scorer(name="length", version="1")
    def is_three(case: EvalCase[str, int], output: int, ctx: TrialContext) -> ScoreValue:
        passed = output == case.expected
        return ScoreValue(1.0 if passed else 0.0, passed, f"expected {case.expected}, got {output}")

    suite = create_suite(
        EvalDefinition(
            name="inferred",
            dataset=Dataset(id="inferred", cases=[EvalCase(id="a", input="abc", expected=3)]),
            task=length,
            scorers=[is_three],
        )
    )

    assert [test.name for test in suite.tests] == ["a"]
