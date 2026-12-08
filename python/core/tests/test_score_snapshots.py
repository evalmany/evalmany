"""Score validation must preserve evidence and distinguish misuse from quality."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from python.core.tests.support import SPEC, MemoryReporter, asynctest
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    Event,
    ScoreValue,
    TrialContext,
    jsonl_file,
    read_runs,
    run_eval,
    scorer,
)
from trialkit.core.adapter import CaseMarks, EvalTestContext, create_eval_suite, eval_settings


@asynctest
async def test_snapshots_score_and_check_data(tmp_path: Path) -> None:
    fixture = json.loads((SPEC / "fixtures/score-snapshot.json").read_text("utf-8"))
    data: dict[str, Any] = {}
    check_data: dict[str, Any] = {"phase": "checked"}
    gate = asyncio.Event()
    loop = asyncio.get_running_loop()
    path = tmp_path / "run.jsonl"
    sink = jsonl_file(path=path)

    class Delayed:
        async def on_event(self, event: Event) -> None:
            if event["type"] == "RunStarted":
                await gate.wait()
            result = sink.on_event(event)
            if result is not None:
                await result

    @scorer(name="pass", version="1")
    def passing(_: Any, __: Any, ctx: TrialContext) -> ScoreValue:
        data["trial"] = ctx.trial
        return ScoreValue(1, passed=True, data=data)

    class DataCheck:
        name = "data"

        def evaluate(self, _: Any) -> ScoreValue:
            return ScoreValue(1, passed=True, data=check_data)

    class MutateCheck:
        name = "mutate"

        def evaluate(self, _: Any) -> ScoreValue:
            data["self"] = data
            check_data["self"] = check_data
            loop.call_soon_threadsafe(gate.set)
            return ScoreValue(1, passed=True)

    result = await run_eval(
        EvalDefinition(
            "snapshot",
            Dataset(cases=[EvalCase(id="a", input="a")]),
            lambda x: x,
            [passing],
            trials=2,
            early_stop=False,
            checks=[DataCheck(), MutateCheck()],
        ),
        reporters=[Delayed()],
    )
    assert result.reporter_errors == ()
    assert result.summary.ok
    assert [trial.scores[0].data for trial in result.cases[0].trials] == fixture["trialData"]
    assert result.checks[0].data == fixture["checkData"]
    files = list(read_runs([path]))
    assert files[0].problems == []
    assert files[0].runs[0].complete


@pytest.mark.parametrize("form", ["definition", "body", "check"])
@asynctest
async def test_score_snapshots_preserve_key_order(form: str, tmp_path: Path) -> None:
    fixture = json.loads((SPEC / "fixtures/score-key-order.json").read_text("utf-8"))
    data = fixture["data"]
    seen: list[Any] = []
    path = tmp_path / "order.jsonl"
    sink = jsonl_file(path=path)

    class Recorder:
        async def on_event(self, event: Event) -> None:
            if event["type"] == "TrialCompleted":
                seen.extend(score["data"] for score in event["scores"] if score["name"] == "order")
            elif event["type"] == "CheckCompleted":
                seen.append(event["data"])
            result = sink.on_event(event)
            if result is not None:
                await result

    @scorer(name="order", version="1")
    def ordered(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True, data=data)

    @scorer(name="pass", version="1")
    def passing(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    class OrderedCheck:
        name = "order"

        def evaluate(self, _: Any) -> ScoreValue:
            return ScoreValue(1, passed=True, data=data)

    if form == "body":
        suite = create_eval_suite(
            eval_settings("order", task=lambda x: x, reporters=[Recorder()]),
            [("a", CaseMarks())],
        )

        async def body(ctx: EvalTestContext) -> None:
            await ctx.score(ordered, "ok")

        await suite.cases[0].run(body)
        await suite.close()
    else:
        await run_eval(
            EvalDefinition(
                "order",
                Dataset(cases=[EvalCase(id="a", input="a")]),
                lambda x: x,
                [ordered] if form == "definition" else [passing],
                checks=[OrderedCheck()] if form == "check" else [],
            ),
            reporters=[Recorder()],
        )
    assert [json.dumps(value, separators=(",", ":")) for value in seen] == [fixture["json"]]
    assert seen[0] is not data
    assert seen[0]["a"] is not data["a"]
    assert f'"data":{fixture["json"]}' in path.read_text("utf-8")


@asynctest
async def test_ordered_score_snapshots_keep_canonical_first_problem() -> None:
    @scorer(name="invalid", version="1")
    def invalid(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True, data={"z": float("nan"), "a": float("inf")})

    result = await run_eval(
        EvalDefinition(
            "invalid-order",
            Dataset(cases=[EvalCase(id="a", input="a")]),
            lambda x: x,
            [invalid],
        )
    )
    trial = result.cases[0].trials[0]
    assert trial.outcome == "error"
    assert trial.error_class == "misuse"
    assert trial.error is not None
    assert "Infinity is not valid JSON" in trial.error.message


@pytest.mark.parametrize("form", ["definition", "body", "check"])
@pytest.mark.parametrize("kind", ["dict", "cancel", "throw"])
@asynctest
async def test_unreadable_results_are_misuse(form: str, kind: str) -> None:
    class BadDict(dict[str, Any]):
        def __getitem__(self, key: str) -> Any:
            # A cancellation that nobody requested is a bad value, not a cancelled scorer.
            if kind == "cancel":
                raise asyncio.CancelledError("cannot read score data")
            raise TypeError("cannot read score data")

    def evaluate() -> ScoreValue:
        if kind == "throw":
            raise TypeError("evaluation failed")
        return ScoreValue(1, passed=True, data=BadDict(x=1))

    @scorer(name="broken", version="1")
    def broken(*_: Any) -> ScoreValue:
        return evaluate()

    @scorer(name="pass", version="1")
    def passing(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    reporter = MemoryReporter()
    outcome = "fail" if kind == "throw" else "error"
    if form == "body":
        suite = create_eval_suite(
            eval_settings("validation", task=lambda x: x, reporters=[reporter]),
            [("a", CaseMarks())],
        )

        async def body(ctx: EvalTestContext) -> None:
            await ctx.score(broken, "ok")

        with pytest.raises((AssertionError, TypeError)):
            await suite.cases[0].run(body)
        await suite.close()
        completed = next(event for event in reporter.events if event["type"] == "TrialCompleted")
        assert completed["outcome"] == outcome
        if kind != "throw":
            assert completed["errorClass"] == "misuse"
    else:

        class Check:
            name = "broken"

            def evaluate(self, _: Any) -> ScoreValue:
                return evaluate()

        result = await run_eval(
            EvalDefinition(
                "validation",
                Dataset(cases=[EvalCase(id="a", input="a")]),
                lambda x: x,
                [broken] if form == "definition" else [passing],
                checks=[Check()] if form == "check" else [],
            ),
            reporters=[reporter],
        )
        result_item = result.checks[0] if form == "check" else result.cases[0].trials[0]
        assert result_item.outcome == outcome
        if kind != "throw":
            assert result_item.error_class == "misuse"
            assert result.cases[0].failures == 0
