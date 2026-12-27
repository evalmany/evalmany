"""The same input-isolation scenarios run in the TypeScript core tests."""

from __future__ import annotations

import json
import sys
from types import MappingProxyType
from typing import Any

import pytest

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    run_eval,
    scorer,
)
from evalmany.core._trial import _copy_input
from python.core.tests.support import asynctest, read_spec

FIXTURE = read_spec("fixtures/input-isolation.json")


@pytest.mark.parametrize("scenario", FIXTURE["cases"], ids=lambda row: row["why"])
@asynctest
async def test_each_trial_receives_an_independent_input(scenario: dict[str, Any]) -> None:
    original = json.loads(json.dumps(FIXTURE["input"]))
    seen: list[Any] = []
    received: list[Any] = []
    scorer_saw_trial_input: list[bool] = []

    async def task(value: dict[str, Any], ctx: TrialContext) -> str:
        seen.append(json.loads(json.dumps(value)))
        received.append(value)
        value["messages"].append(f"trial {ctx.trial}")
        value["nested"]["count"] += 1
        step = scenario["steps"][ctx.trial - 1]
        if step in ("cycle", "cycleAndThrow"):
            value["self"] = value
        if step in ("appendAndThrow", "cycleAndThrow"):
            raise ValueError("quality failure")
        return "ok"

    @scorer(name="ok", version="1")
    def passing(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        scorer_saw_trial_input.append(case.input is received[ctx.trial - 1])
        return ScoreValue(1, passed=True)

    definition = EvalDefinition(
        name=f"input-{scenario['why']}",
        dataset=Dataset(cases=[EvalCase(id="case", input=original)]),
        task=task,
        scorers=[passing],
        trials=scenario["trials"],
        error_retries=scenario["errorRetries"],
        early_stop=False,
    )
    result = await run_eval(definition)
    assert [trial.outcome for trial in result.cases[0].trials] == scenario["outcomes"]
    assert seen == [FIXTURE["input"]] * len(scenario["steps"])
    assert original == FIXTURE["input"]
    assert received[0] is not received[1]
    assert scorer_saw_trial_input == [True for outcome in scenario["outcomes"] if outcome == "pass"]


class Payload(dict[str, Any]):
    def toJSON(self) -> dict[str, str]:
        return {"kind": "class"}


@asynctest
async def test_class_instance_reaches_the_task_unchanged_and_is_recorded() -> None:
    # Python records the dict contents, not the toJSON result.
    original = Payload(values=[1, 2])
    received: list[Payload] = []

    async def task(value: Payload) -> str:
        received.append(value)
        return "ok"

    @scorer(name="ok", version="1")
    def passing(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        return ScoreValue(1, passed=True)

    result = await run_eval(
        EvalDefinition(
            name="class-input",
            dataset=Dataset(cases=[EvalCase(id="case", input=original)]),
            task=task,
            scorers=[passing],
            trials=2,
            early_stop=False,
        )
    )
    assert len(received) == 2
    assert all(value is original for value in received)
    assert [trial.outcome for trial in result.cases[0].trials] == ["pass", "pass"]
    for trial in result.cases[0].trials:
        assert [(item.name, item.value) for item in trial.attachments] == [
            ("run", {"input": {"values": [1, 2]}, "output": "ok"})
        ]


def test_only_exact_dicts_lists_and_tuples_are_copied() -> None:
    class ListSubclass(list[int]):
        pass

    class TupleSubclass(tuple[int, ...]):
        pass

    shared = {"value": 1}
    mapping = MappingProxyType({"nested": [1]})
    tuple_value = ([2],)
    custom = Payload(nested=[3])
    custom_list = ListSubclass([4])
    custom_tuple = TupleSubclass((5,))
    original = {
        "list": [shared],
        "same": shared,
        "mapping": mapping,
        "tuple": tuple_value,
        "same_tuple": tuple_value,
        "custom": custom,
        "custom_list": custom_list,
        "custom_tuple": custom_tuple,
    }
    copied = _copy_input(original)
    assert copied is not original
    assert copied["list"] is not original["list"]
    assert copied["list"][0] is copied["same"]
    assert copied["same"] is not shared
    assert copied["mapping"] is mapping
    assert copied["tuple"] is not tuple_value
    assert copied["tuple"] is copied["same_tuple"]
    assert copied["tuple"][0] is not tuple_value[0]
    assert copied["custom"] is custom
    assert copied["custom_list"] is custom_list
    assert copied["custom_tuple"] is custom_tuple


@asynctest
async def test_a_tuple_containing_a_list_is_isolated_per_trial() -> None:
    original = ([{"count": 1}],)
    seen: list[int] = []
    received: list[tuple[list[dict[str, int]]]] = []

    async def task(value: tuple[list[dict[str, int]]], ctx: TrialContext) -> str:
        received.append(value)
        seen.append(value[0][0]["count"])
        if ctx.trial == 1:
            value[0][0]["count"] = 2
        return "ok"

    @scorer(name="ok", version="1")
    def passing(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        return ScoreValue(1, passed=True)

    result = await run_eval(
        EvalDefinition(
            name="tuple-input",
            dataset=Dataset(cases=[EvalCase(id="case", input=original)]),
            task=task,
            scorers=[passing],
            trials=2,
            early_stop=False,
        )
    )
    assert [trial.outcome for trial in result.cases[0].trials] == ["pass", "pass"]
    assert seen == [1, 1]
    assert original == ([{"count": 1}],)
    assert len(received) == 2
    assert all(type(value) is tuple and value is not original for value in received)
    assert received[0][0] is not received[1][0]


@asynctest
async def test_plain_dict_with_a_tojson_key_is_isolated_per_trial() -> None:
    # Python treats toJSON as a normal dictionary key, not a serialization hook.
    original = {"toJSON": "value", "nested": {"count": 1}}
    seen: list[int] = []

    async def task(value: dict[str, Any], ctx: TrialContext) -> str:
        seen.append(value["nested"]["count"])
        if ctx.trial == 1:
            value["nested"]["count"] = 2
        return "ok"

    @scorer(name="ok", version="1")
    def passing(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        return ScoreValue(1, passed=True)

    result = await run_eval(
        EvalDefinition(
            name="dict-to-json-key",
            dataset=Dataset(cases=[EvalCase(id="case", input=original)]),
            task=task,
            scorers=[passing],
            trials=2,
            early_stop=False,
        )
    )
    assert [trial.outcome for trial in result.cases[0].trials] == ["pass", "pass"]
    assert seen == [1, 1]
    assert original == {"toJSON": "value", "nested": {"count": 1}}


def test_deeper_than_the_recursion_limit_is_copied_without_recursing() -> None:
    # The dataset depth limit is 500, so exercise the copier directly above the stack limit.
    levels = sys.getrecursionlimit() + 100
    source: Any = {}
    for _ in range(levels):
        source = {"child": ([source],)}
    original = source
    copied = _copy_input(source)
    for _ in range(levels):
        assert copied is not original
        assert copied["child"] is not original["child"]
        assert copied["child"][0] is not original["child"][0]
        copied = copied["child"][0][0]
        original = original["child"][0][0]
    assert copied is not original
    assert copied == {}


def test_a_cycle_introduced_after_validation_is_rejected() -> None:
    value: list[Any] = []
    value.append(value)
    with pytest.raises(TypeError):
        _copy_input(value)
