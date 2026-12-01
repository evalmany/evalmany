"""Completed evidence stays immutable across checks and reporter queues."""

from __future__ import annotations

import asyncio
import contextlib
import json
from collections.abc import Sequence
from typing import Any, cast

from python.core.tests.support import SPEC, asynctest
from trialkit.core import (
    CaseResult,
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    scorer,
)
from trialkit.core.adapter import start_run

FIXTURE = json.loads((SPEC / "fixtures/immutable-evidence.json").read_text("utf-8"))


def overwrite(row: CaseResult) -> None:
    trial = row.trials[0]
    data = trial.scores[0].data
    attachment = next(item for item in trial.attachments if item.name == "evidence")
    value = attachment.value
    for target, key in (
        (data, "violations"),
        (data["items"][0], "violations"),
        (value, "violations"),
        (value["items"][0], "violations"),
        (trial.metrics, "violations"),
    ):
        with contextlib.suppress(TypeError):
            cast(Any, target)[key] = FIXTURE["attemptedValue"]
    with contextlib.suppress(TypeError):
        data["items"].append({"violations": FIXTURE["attemptedValue"]})


@asynctest
async def test_stored_evidence_is_immutable() -> None:
    events: list[Any] = []
    queued: list[Any] = []
    gate = asyncio.Event()

    class Immediate:
        def on_event(self, event: Any) -> None:
            events.append(event)

    class Queued:
        async def on_event(self, event: Any) -> None:
            await gate.wait()
            queued.append(event)

    def task(value: str, ctx: TrialContext) -> str:
        ctx.attach("evidence", FIXTURE["attachment"])
        ctx.metric("violations", FIXTURE["metric"])
        ctx.add_usage(input_tokens=2)
        return value

    @scorer(name="evidence", version="1")
    def evidence(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
        return ScoreValue(1, passed=True, data=FIXTURE["scoreData"])

    class MutationCheck:
        name = "attempt mutation"

        def evaluate(self, rows: Sequence[CaseResult]) -> ScoreValue:
            overwrite(rows[0])
            return ScoreValue(1, passed=True)

    class NoViolations:
        name = "no violations"

        def evaluate(self, rows: Sequence[CaseResult]) -> ScoreValue:
            return ScoreValue(0, rows[0].trials[0].scores[0].data["violations"] == 0)

    case = EvalCase[str, str](id="a", input="input")
    run = await start_run(
        EvalDefinition(
            "immutable evidence",
            Dataset(cases=[case]),
            task,
            [evidence],
            checks=[MutationCheck(), NoViolations()],
        ),
        reporters=[Immediate(), Queued()],
    )
    completed = await run.run_case(case)
    overwrite(completed)
    finishing = asyncio.create_task(run.finish())
    gate.set()
    result = await finishing
    trial = result.cases[0].trials[0]
    assert trial.scores[0].data == FIXTURE["scoreData"]
    assert len(trial.scores) == 1
    attachment = next(item for item in trial.attachments if item.name == "evidence")
    assert attachment.value == FIXTURE["attachment"]
    assert trial.metrics == {"violations": FIXTURE["metric"]}
    assert trial.usage is not None
    assert trial.usage.input_tokens == 2
    assert result.checks[1].outcome == FIXTURE["checkOutcome"]
    assert result.summary.ok is FIXTURE["ok"]
    for delivered in (events, queued):
        event = next(item for item in delivered if item["type"] == "TrialCompleted")
        assert event["scores"][0]["data"] == FIXTURE["scoreData"]
        attachment_event = next(
            item
            for item in delivered
            if item["type"] == "AttachmentAdded" and item["name"] == "evidence"
        )
        assert attachment_event["value"] == FIXTURE["attachment"]
