"""Helpers that the tests of evalmany.report_mlflow share: sample evals and small functions."""

from __future__ import annotations

import asyncio
import functools
import inspect
import json
from collections.abc import Callable, Coroutine
from typing import Any, ParamSpec

from mlflow_fake import Call, FakeAssessment, FakeMlflow, FakeRun, latest_metrics

from evalmany.core import (
    AtLeast,
    Dataset,
    EvalCase,
    EvalDefinition,
    Event,
    Reporter,
    RunResult,
    ScoreValue,
    TrialContext,
    rate,
    run_eval,
    scorer,
    tag,
)

HOST = "http://mlflow.test"
LABELS = {"model": "fake:model", "prompt": "support@1"}

CREATE = "/api/2.0/mlflow/runs/create"
LOG = "/api/2.0/mlflow/runs/log-batch"
UPDATE = "/api/2.0/mlflow/runs/update"
GET_BY_NAME = "/api/2.0/mlflow/experiments/get-by-name"
CREATE_EXPERIMENT = "/api/2.0/mlflow/experiments/create"

P = ParamSpec("P")


def asynctest(test: Callable[P, Coroutine[Any, Any, None]]) -> Callable[P, None]:
    """Runs an async test function in its own event loop (there is no pytest plugin for it)."""

    @functools.wraps(test)
    def run(*args: P.args, **kwargs: P.kwargs) -> None:
        asyncio.run(test(*args, **kwargs))

    return run


def hits_json_decoder_limit(text: str) -> bool:
    """Check whether this interpreter decodes this well-formed JSON, regardless of depth."""
    try:
        json.loads(text, parse_int=float)
    except RecursionError:
        return True
    return False


async def deliver(reporter: Reporter, event: Any) -> None:
    """Gives one event to a reporter, and waits for it when the reporter is a coroutine function."""
    result = reporter.on_event(event)
    if inspect.isawaitable(result):
        await result


class Recorder:
    """A reporter that keeps the events, so that a test knows the ids and times of a real run."""

    def __init__(self) -> None:
        self.events: list[Event] = []

    def on_event(self, event: Event) -> None:
        self.events.append(event)


def event_of(events: list[Event], kind: str) -> Any:
    for event in events:
        if event["type"] == kind:
            return event
    raise AssertionError(f"the run has no {kind} event")


@scorer(name="exact", version="1")
def exact(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    if output == case.expected:
        return ScoreValue(1.0, passed=True)
    return ScoreValue(0.0, passed=False, reason=f"expected {case.expected}, got {output}")


@scorer(name="politeness", version="rubric@1")
def politeness(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    """A scorer that reports the way a judge of `evalmany-judge` does: `data.judge`."""
    judge = {
        "model": "fake:judge",
        "replyModel": "fake-judge-1",
        "template": "rubric@1",
        "promptHash": "sha256:abc",
    }
    return ScoreValue(1.0, passed=True, reason="polite", data={"judge": judge})


CAPITALS = {
    "France": "Paris",
    "Japan": "Tokyo",
    "Brazil": "Brasilia",
    "Peru": "Lima",
    "Italy": "Rome",
    "Chad": "N'Djamena",
}

# What the task does in the first and the second trial of each case.
PLAN = {
    "france": ["pass", "pass"],
    "japan": ["fail", "pass"],
    "brazil": ["fail", "fail"],
    "peru": ["throw"],
    "rome": ["pass", "pass"],
}


def capitals() -> EvalDefinition[str, str, str]:
    """One eval with every kind of outcome. Two trials per case, and one of them is enough:

    | case   | tags             | trials         | case outcome | trace |
    | ------ | ---------------- | -------------- | ------------ | ----- |
    | france | europe, easy     | pass, pass     | pass         | yes   |
    | japan  | asia, easy       | fail, pass     | pass         | yes   |
    | brazil | americas, hard   | fail, fail     | fail         | yes   |
    | peru   | americas, hard   | error          | error        | yes   |
    | rome   | europe           | pass, pass     | pass         | no    |
    | chad   |                  | (dataset skip) | skip         | no    |

    Each trial uses 10 input and 5 output tokens, and each trace id is `tr-<case>-<trial>`. The
    check `europe` passes, and the check `americas` ends in `error`, because `peru` did.
    """

    async def task(country: str, ctx: TrialContext) -> str:
        if ctx.case_id != "rome":
            ctx.trace_id = f"tr-{ctx.case_id}-{ctx.trial}"
        ctx.add_usage(10, 5)
        steps = PLAN.get(ctx.case_id, [])
        step = steps[ctx.trial - 1] if ctx.trial <= len(steps) else "pass"
        if step == "throw":
            raise ConnectionError("upstream unavailable")
        return CAPITALS.get(country, "") if step == "pass" else "wrong"

    return EvalDefinition(
        name="capitals",
        dataset=Dataset(
            id="capitals-v1",
            cases=[
                EvalCase("france", "France", "Paris", tags=("europe", "easy")),
                EvalCase("japan", "Japan", "Tokyo", tags=("asia", "easy")),
                EvalCase("brazil", "Brazil", "Brasilia", tags=("americas", "hard")),
                EvalCase("peru", "Peru", "Lima", tags=("americas", "hard")),
                EvalCase("rome", "Italy", "Rome", tags=("europe",)),
                EvalCase("chad", "Chad", "N'Djamena", skip="not ready"),
            ],
        ),
        task=task,
        scorers=[exact, politeness],
        trials=2,
        verdict=AtLeast(1),
        early_stop=False,
        checks=[
            rate("europe", where=tag("europe")).at_least(0.9),
            rate("americas", where=tag("americas")).at_least(0.5),
        ],
    )


def tiny(name: str = "tiny") -> EvalDefinition[str, str, str]:
    """One case that passes, with a trace. Small, for the tests that are not about the metrics."""

    async def task(text: str, ctx: TrialContext) -> str:
        ctx.trace_id = f"tr-{name}"
        return text

    return EvalDefinition(
        name=name,
        dataset=Dataset(id=f"{name}-v1", cases=[EvalCase("a", "right", "right")]),
        task=task,
        scorers=[exact],
    )


def animals() -> EvalDefinition[str, str, str]:
    """A small eval that has a trace on each trial: `tr-animals-<case>`."""

    async def task(text: str, ctx: TrialContext) -> str:
        ctx.trace_id = f"tr-animals-{ctx.case_id}"
        return text

    return EvalDefinition(
        name="animals",
        dataset=Dataset(
            id="animals-v1",
            cases=[
                EvalCase("cat", "cat", "cat", tags=("pets",)),
                EvalCase("lion", "lion", "lion", tags=("wild",)),
            ],
        ),
        task=task,
        scorers=[exact],
    )


def passing(name: str, cases: list[tuple[str, list[str], bool]]) -> EvalDefinition[str, str, str]:
    """An eval whose cases have the given ids and tags. A case passes unless its flag is true."""
    eval_cases = [
        EvalCase(id_, "wrong" if fails else "right", "right", tags=tuple(tags))
        for id_, tags, fails in cases
    ]

    async def task(text: str, ctx: TrialContext) -> str:
        return text

    return EvalDefinition(
        name=name,
        dataset=Dataset(id=f"{name}-v1", cases=eval_cases),
        task=task,
        scorers=[exact],
    )


async def run_with(
    reporter: Reporter,
    definition: EvalDefinition[str, str, str] | None = None,
    **options: Any,
) -> tuple[list[Event], RunResult]:
    """Runs an eval with a recorder and the given reporter. The events are those that it got."""
    recorder = Recorder()
    result = await run_eval(
        definition or capitals(),
        reporters=[recorder, reporter],
        **{"labels": LABELS, **options},
    )
    return recorder.events, result


def calls_to(server: FakeMlflow, method: str, path: str) -> list[Call]:
    """The calls to one endpoint, in order."""
    return [call for call in server.calls if call.method == method and call.path == path]


def body_of(call: Call | None) -> dict[str, Any]:
    if call is None:
        raise AssertionError("the call did not happen")
    body: dict[str, Any] = call.body
    return body


def only_run(server: FakeMlflow) -> FakeRun:
    """The only run that the server has."""
    if len(server.runs) != 1:
        raise AssertionError(f"expected one run, the server has {len(server.runs)}")
    return server.runs[0]


def run_summary(run: FakeRun) -> dict[str, Any]:
    return {"tags": dict(run.tags), "params": dict(run.params), "metrics": latest_metrics(run)}


def metadata_of(item: FakeAssessment) -> dict[str, str]:
    """The metadata of an assessment as text, since MLflow keeps it as a map of text."""
    metadata = item.assessment.get("metadata")
    if not isinstance(metadata, dict):
        raise AssertionError("the assessment has no metadata")
    return {key: str(value) for key, value in metadata.items()}


def sequence_of(server: FakeMlflow) -> list[str]:
    """The kind of each call: the last two parts of the path, or `assessment`."""
    return [
        "assessment" if "/assessments" in call.path else "/".join(call.path.split("/")[-2:])
        for call in server.calls
    ]
